import * as crypto from 'crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';

export type LivenessChallengeId =
  | 'look_straight'
  | 'turn_left'
  | 'turn_right'
  | 'look_up'
  | 'blink'
  | 'hold_center';

export type LivenessDecisionStatus =
  | 'verified'
  | 'retake_required'
  | 'manual_review_required';

export interface LivenessSessionRecord {
  sessionId: string;
  userId: string;
  nonceHash: Buffer;
  challenges: LivenessChallengeId[];
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
  consentRecordedAt: string;
  isSandbox: boolean;
}

const MIDDLE_POOL: LivenessChallengeId[] = [
  'turn_left',
  'turn_right',
  'look_up',
  'blink',
];

const SESSION_TTL_MS = 5 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 10_000;

function sha256Buffer(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

export function generateRandomizedLivenessChallenges(): LivenessChallengeId[] {
  const pool = [...MIDDLE_POOL];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const picked = pool.slice(0, 3);
  return ['look_straight', ...picked, 'hold_center'];
}

export function computeVerifiedAgeEligibility(
  verifiedDob?: Date | string | null,
  referenceDate: Date = new Date(),
): {
  ageYears: number | null;
  eligible18Plus: boolean | null;
  source: 'verified_id_dob' | 'unavailable';
} {
  if (!verifiedDob) {
    return { ageYears: null, eligible18Plus: null, source: 'unavailable' };
  }
  const dob = verifiedDob instanceof Date ? verifiedDob : new Date(verifiedDob);
  if (!Number.isFinite(dob.getTime()) || dob.getTime() > referenceDate.getTime()) {
    return { ageYears: null, eligible18Plus: null, source: 'unavailable' };
  }
  let age = referenceDate.getUTCFullYear() - dob.getUTCFullYear();
  const monthDiff = referenceDate.getUTCMonth() - dob.getUTCMonth();
  if (
    monthDiff < 0 ||
    (monthDiff === 0 && referenceDate.getUTCDate() < dob.getUTCDate())
  ) {
    age -= 1;
  }
  return {
    ageYears: age,
    eligible18Plus: age >= 18,
    source: 'verified_id_dob',
  };
}

/**
 * Server-bound active liveness session manager.
 *
 * - Binds every capture attempt to a cryptographic single-use nonce, expiry (5 min),
 *   and authenticated user ID.
 * - Rejects expired, cross-user, mismatched, or replayed nonces atomically.
 * - Never logs biometric images, nonces, or DOB values.
 *
 * Production multi-replica note: back this store with Redis/PostgreSQL before
 * running multiple backend instances behind a load balancer.
 */
@Injectable()
export class LivenessSessionService {
  private readonly logger = new Logger(LivenessSessionService.name);
  private readonly sessions = new Map<string, LivenessSessionRecord>();

  private pruneExpired(now: number) {
    if (this.sessions.size < MAX_ACTIVE_SESSIONS / 2) return;
    for (const [id, rec] of this.sessions.entries()) {
      if (rec.expiresAt < now || (rec.consumedAt && now - rec.consumedAt > 60_000)) {
        this.sessions.delete(id);
      }
    }
    if (this.sessions.size >= MAX_ACTIVE_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey) this.sessions.delete(oldestKey);
    }
  }

  private getProviderInfo(): {
    configured: boolean;
    provider: string;
    isSandbox: boolean;
  } {
    const url = process.env.FACE_MATCH_SERVICE_URL?.trim();
    const isProd = process.env.NODE_ENV === 'production';
    if (url) {
      const isSandbox =
        !isProd || process.env.FACE_MATCH_ENV?.trim().toLowerCase() === 'sandbox';
      return {
        configured: true,
        provider: process.env.LIVENESS_PROVIDER?.trim() || 'face_service',
        isSandbox,
      };
    }
    const cfId = process.env.CASHFREE_SECURE_ID_CLIENT_ID?.trim();
    const cfSecret = process.env.CASHFREE_SECURE_ID_CLIENT_SECRET?.trim();
    const cfBase = process.env.CASHFREE_SECURE_ID_BASE_URL?.trim();
    if (cfId && cfSecret && cfBase) {
      const isSandbox = !isProd || /sandbox\.cashfree\.com/i.test(cfBase);
      return {
        configured: true,
        provider: 'cashfree_face_liveness',
        isSandbox,
      };
    }
    return {
      configured: false,
      provider: 'manual_review',
      isSandbox: true,
    };
  }

  createSession(userId: string, consentAccepted: boolean) {
    if (!userId) {
      throw new ForbiddenException('Authenticated user is required.');
    }
    if (consentAccepted !== true) {
      throw new BadRequestException(
        'Explicit biometric capture consent is required before starting liveness verification.',
      );
    }

    const now = Date.now();
    this.pruneExpired(now);

    const sessionId = crypto.randomUUID();
    const nonce = crypto.randomBytes(24).toString('base64url');
    const expiresAt = now + SESSION_TTL_MS;
    const challenges = generateRandomizedLivenessChallenges();
    const providerInfo = this.getProviderInfo();
    const consentRecordedAt = new Date(now).toISOString();

    this.sessions.set(sessionId, {
      sessionId,
      userId,
      nonceHash: sha256Buffer(nonce),
      challenges,
      createdAt: now,
      expiresAt,
      consumedAt: null,
      consentRecordedAt,
      isSandbox: providerInfo.isSandbox,
    });

    this.logger.log(
      `[Liveness] Created session (configured=${providerInfo.configured}, sandbox=${providerInfo.isSandbox})`,
    );

    return {
      sessionId,
      nonce,
      expiresAt: new Date(expiresAt).toISOString(),
      expiresInSeconds: Math.floor(SESSION_TTL_MS / 1000),
      challenges,
      singleCaptureOnly: true,
      frontCameraRequired: true,
      providerConfigured: providerInfo.configured,
      provider: providerInfo.provider,
      mode: providerInfo.configured ? 'provider' : 'manual_review',
      isSandbox: providerInfo.isSandbox,
      consentRecordedAt,
      privacyNotice:
        'Your front-camera selfie is transferred over HTTPS solely for identity verification and is never saved to your public gallery or logs.',
    };
  }

  consumeSession(
    userId: string,
    sessionId: string,
    nonce: string,
  ): LivenessSessionRecord {
    const cleanSessionId = String(sessionId || '').trim();
    const cleanNonce = String(nonce || '').trim();
    if (!cleanSessionId || !cleanNonce) {
      throw new BadRequestException(
        'Liveness sessionId and nonce are required. Start a new liveness session first.',
      );
    }

    const rec = this.sessions.get(cleanSessionId);
    if (!rec) {
      throw new BadRequestException(
        'Liveness session not found or expired. Please start a new check.',
      );
    }
    if (rec.userId !== userId) {
      throw new ForbiddenException(
        'This liveness session does not belong to the authenticated account.',
      );
    }
    if (Date.now() > rec.expiresAt) {
      this.sessions.delete(cleanSessionId);
      throw new BadRequestException(
        'Liveness session has expired. Please start a fresh check.',
      );
    }
    if (rec.consumedAt !== null) {
      throw new BadRequestException(
        'This liveness session nonce was already used. Replay attempts are rejected.',
      );
    }

    const expectedHash = rec.nonceHash;
    const providedHash = sha256Buffer(cleanNonce);
    if (
      expectedHash.length !== providedHash.length ||
      !crypto.timingSafeEqual(expectedHash, providedHash)
    ) {
      throw new ForbiddenException('Invalid liveness session nonce.');
    }

    rec.consumedAt = Date.now();
    return rec;
  }
}
