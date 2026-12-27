import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

export type DigiLockerDocType = 'AADHAAR' | 'PAN' | 'DRIVING_LICENSE';

export interface DigiLockerCreateUrlResult {
  provider: 'cashfree_digilocker';
  environment: 'sandbox' | 'production';
  isSandbox: boolean;
  documentType: DigiLockerDocType;
  verificationId: string;
  referenceId: string | null;
  url: string;
  status: string;
  expiresInSeconds: number;
  message: string;
}

export interface DigiLockerStatusResult {
  provider: 'cashfree_digilocker';
  environment: 'sandbox' | 'production';
  isSandbox: boolean;
  verificationId: string;
  referenceId: string | null;
  status: string;
  documentConsent: string[];
}

export interface DigiLockerPhotoFetchResult {
  documentFetched: boolean;
  photoFetched: boolean;
  photoByteLength: number | null;
}

export interface CashfreeFaceLivenessResult {
  configured: boolean;
  provider: 'cashfree_face_liveness' | 'manual_review';
  environment: 'sandbox' | 'production' | null;
  isSandbox: boolean;
  status: 'verified' | 'retake_required' | 'manual_review_required';
  providerStatus: string | null;
  isLive: boolean | null;
  livenessScore: number | null;
  message: string;
}

export interface CashfreeFaceMatchResult {
  configured: boolean;
  provider: 'cashfree_face_match' | 'manual_review';
  environment: 'sandbox' | 'production' | null;
  isSandbox: boolean;
  matched: boolean | null;
  score: number | null;
  message: string;
}

/**
 * Cashfree DigiLocker V2 adapter for Customer Aadhaar verification.
 *
 * Scope strictly limited to:
 *   1. Create DigiLocker consent URL (POST /digilocker)
 *   2. Check AUTHENTICATED status (GET /digilocker?verification_id=...)
 *   3. Fetch Aadhaar `photo_link` strictly in memory (GET /digilocker/document/AADHAAR)
 *
 * Guarantees:
 *   - Never returns, persists, or logs `photo_link`, base64 bytes, XML, Aadhaar number, OTP, or secrets.
 *   - Sandbox results never approve production KYC.
 */
@Injectable()
export class CashfreeDigiLockerService {
  private readonly logger = new Logger(CashfreeDigiLockerService.name);
  private readonly timeoutMs = 12_000;

  hasConfig(): boolean {
    return Boolean(
      process.env.CASHFREE_SECURE_ID_CLIENT_ID?.trim() &&
        process.env.CASHFREE_SECURE_ID_CLIENT_SECRET?.trim() &&
        process.env.CASHFREE_SECURE_ID_BASE_URL?.trim(),
    );
  }

  private getBaseUrl(): string {
    return (process.env.CASHFREE_SECURE_ID_BASE_URL || '').trim().replace(/\/+$/, '');
  }

  private getEnvironment(): 'sandbox' | 'production' {
    return /sandbox\.cashfree\.com/i.test(this.getBaseUrl()) ? 'sandbox' : 'production';
  }

  private getHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'x-client-id': process.env.CASHFREE_SECURE_ID_CLIENT_ID!.trim(),
      'x-client-secret': process.env.CASHFREE_SECURE_ID_CLIENT_SECRET!.trim(),
      'x-api-version': (process.env.CASHFREE_SECURE_ID_API_VERSION || '2025-11-01').trim(),
    };
  }

  private async requestJson(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<any> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const safeRoute = path.split('?')[0];
    try {
      const res = await fetch(`${this.getBaseUrl()}${path}`, {
        method,
        headers: this.getHeaders(),
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const sanitizedMsg =
          typeof json?.message === 'string' && json.message.length <= 160
            ? json.message
            : `Provider returned HTTP ${res.status}.`;
        this.logger.warn(`Cashfree DigiLocker ${method} ${safeRoute} returned HTTP ${res.status}.`);
        if (json?.code === 'ip_validation_failed') {
          throw new ServiceUnavailableException(
            'DigiLocker provider IP whitelist is pending. Your account remains pending verification.',
          );
        }
        if (res.status === 429) {
          throw new ServiceUnavailableException(
            'Verification provider rate limit reached. Please try later; your verification is still pending.',
          );
        }
        if (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 403) {
          throw new BadRequestException(sanitizedMsg);
        }
        throw new ServiceUnavailableException('DigiLocker provider is temporarily unavailable. Please retry.');
      }
      return json;
    } catch (err: any) {
      if (err instanceof BadRequestException || err instanceof ServiceUnavailableException) {
        throw err;
      }
      this.logger.warn(`Cashfree DigiLocker ${method} ${safeRoute} failed or timed out.`);
      throw new ServiceUnavailableException('DigiLocker provider request timed out or failed. Please retry.');
    } finally {
      clearTimeout(timer);
    }
  }

  async createDigiLockerUrl(
    verificationId: string,
    redirectUrl: string,
    documentType: DigiLockerDocType = 'AADHAAR',
  ): Promise<DigiLockerCreateUrlResult> {
    if (!this.hasConfig()) {
      throw new ServiceUnavailableException(
        'Cashfree DigiLocker is not configured on this server. No verification was started.',
      );
    }
    const env = this.getEnvironment();
    const data = await this.requestJson('POST', '/digilocker', {
      verification_id: verificationId,
      document_requested: [documentType],
      redirect_url: redirectUrl,
      user_flow: 'signup',
    });
    const url = typeof data?.url === 'string' ? data.url.trim() : '';
    if (!url || !/^https:\/\//i.test(url)) {
      throw new ServiceUnavailableException(
        'DigiLocker did not return a valid HTTPS consent URL. Please retry.',
      );
    }
    const referenceId = data?.reference_id != null ? String(data.reference_id) : null;
    const status = String(data?.status || 'PENDING').toUpperCase();
    return {
      provider: 'cashfree_digilocker',
      environment: env,
      isSandbox: env === 'sandbox',
      documentType,
      verificationId: String(data?.verification_id || verificationId),
      referenceId,
      url,
      status,
      expiresInSeconds: 600,
      message:
        env === 'sandbox'
          ? `Sandbox DigiLocker link ready for ${documentType}. Complete OTP & consent; sandbox never approves live KYC.`
          : `Complete OTP and share consent on DigiLocker to verify your ${documentType}.`,
    };
  }

  async getDigiLockerStatus(verificationId: string): Promise<DigiLockerStatusResult> {
    if (!this.hasConfig()) {
      throw new ServiceUnavailableException(
        'Cashfree DigiLocker is not configured on this server.',
      );
    }
    const env = this.getEnvironment();
    const data = await this.requestJson(
      'GET',
      `/digilocker?verification_id=${encodeURIComponent(verificationId)}`,
    );
    const status = String(data?.status || 'PENDING').toUpperCase();
    const documentConsent = Array.isArray(data?.document_consent)
      ? data.document_consent.map((d: unknown) => String(d).toUpperCase())
      : [];
    return {
      provider: 'cashfree_digilocker',
      environment: env,
      isSandbox: env === 'sandbox',
      verificationId: String(data?.verification_id || verificationId),
      referenceId: data?.reference_id != null ? String(data.reference_id) : null,
      status,
      documentConsent,
    };
  }

  /**
   * Calls GET /digilocker/document/{documentType} and validates presence strictly in memory.
   * Never returns, persists, or logs `photo_link`, raw image bytes, XML, PDF, or ID numbers.
   */
  async fetchDigiLockerAadhaarPhotoMeta(
    verificationId: string,
    documentType: DigiLockerDocType = 'AADHAAR',
  ): Promise<DigiLockerPhotoFetchResult> {
    if (!this.hasConfig()) {
      throw new ServiceUnavailableException(
        'Cashfree DigiLocker is not configured on this server.',
      );
    }
    const data = await this.requestJson(
      'GET',
      `/digilocker/document/${documentType}?verification_id=${encodeURIComponent(verificationId)}`,
    );
    let rawPhoto: string | null =
      typeof data?.photo_link === 'string' && data.photo_link.trim().length > 0
        ? data.photo_link.trim()
        : null;
    let photoByteLength: number | null = null;
    if (rawPhoto) {
      const cleanB64 = rawPhoto.replace(/^data:image\/[a-zA-Z+]+;base64,/, '');
      const measured = Buffer.from(cleanB64, 'base64').length;
      rawPhoto = null;
      if (measured > 0) photoByteLength = measured;
    }
    const photoFetched = photoByteLength !== null;
    if (documentType === 'AADHAAR') {
      return { documentFetched: photoFetched, photoFetched, photoByteLength };
    }
    const docPresent =
      photoFetched ||
      String(data?.status || '').toUpperCase() === 'SUCCESS' ||
      Boolean(data?.xml_file || data?.pdf_file || data?.pan_number || data?.dl_number || data?.name);
    return { documentFetched: docPresent, photoFetched, photoByteLength };
  }

  /**
   * Calls Cashfree Secure ID Face Liveness (POST /face-liveness) with multipart image bytes.
   * Never logs image bytes, verification tokens, or visual age/gender estimates.
   * Sandbox responses (`sandbox.cashfree.com`) are tagged isSandbox=true and NEVER approve live KYC.
   */
  async verifyFaceLiveness(
    verificationId: string,
    imageBytes: Buffer,
    mimeType = 'image/jpeg',
    fileName = 'selfie.jpg',
  ): Promise<CashfreeFaceLivenessResult> {
    if (!this.hasConfig()) {
      return {
        configured: false,
        provider: 'manual_review',
        environment: null,
        isSandbox: true,
        status: 'manual_review_required',
        providerStatus: null,
        isLive: null,
        livenessScore: null,
        message: 'Cashfree Face Liveness is not configured on this server. Queued for manual review.',
      };
    }

    const env = this.getEnvironment();
    const isSandbox = env === 'sandbox';
    const thresholdRaw = Number(process.env.FACE_LIVENESS_THRESHOLD);
    const threshold = Number.isFinite(thresholdRaw) && thresholdRaw > 0 && thresholdRaw <= 1 ? thresholdRaw : 0.75;

    const form = new FormData();
    form.append('verification_id', verificationId.slice(0, 50));
    form.append('image', new Blob([new Uint8Array(imageBytes)], { type: mimeType || 'image/jpeg' }), fileName);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.getBaseUrl()}/face-liveness`, {
        method: 'POST',
        headers: {
          'x-client-id': process.env.CASHFREE_SECURE_ID_CLIENT_ID!.trim(),
          'x-client-secret': process.env.CASHFREE_SECURE_ID_CLIENT_SECRET!.trim(),
          'x-api-version': (process.env.CASHFREE_SECURE_ID_API_VERSION || '2024-12-01').trim(),
        },
        body: form,
        signal: controller.signal,
      });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        this.logger.warn(`Cashfree face-liveness returned HTTP ${res.status}.`);
        return {
          configured: true,
          provider: 'cashfree_face_liveness',
          environment: env,
          isSandbox,
          status: 'manual_review_required',
          providerStatus: `HTTP_${res.status}`,
          isLive: null,
          livenessScore: null,
          message: 'Automated liveness provider could not confirm right now. Queued for manual review.',
        };
      }

      const providerStatus = String(json?.status || '').toUpperCase() || null;
      const score =
        typeof json?.liveness_score === 'number' && Number.isFinite(json.liveness_score)
          ? json.liveness_score
          : null;
      const isLive = typeof json?.liveness === 'boolean' ? json.liveness : null;

      if (providerStatus === 'MULTIPLE_FACES_DETECTED') {
        return {
          configured: true,
          provider: 'cashfree_face_liveness',
          environment: env,
          isSandbox,
          status: 'retake_required',
          providerStatus,
          isLive: false,
          livenessScore: score,
          message: 'Multiple faces detected. Ensure only you are in the frame and retake.',
        };
      }
      if (providerStatus === 'FACE_NOT_DETECTED') {
        return {
          configured: true,
          provider: 'cashfree_face_liveness',
          environment: env,
          isSandbox,
          status: 'retake_required',
          providerStatus,
          isLive: false,
          livenessScore: score,
          message: 'No clear face was detected. Retake in good lighting facing the front camera.',
        };
      }
      if (
        providerStatus === 'REAL_FACE_NOT_DETECTED' ||
        isLive === false ||
        (score !== null && score < threshold)
      ) {
        return {
          configured: true,
          provider: 'cashfree_face_liveness',
          environment: env,
          isSandbox,
          status: 'retake_required',
          providerStatus,
          isLive: false,
          livenessScore: score,
          message: 'Real live face could not be confirmed (photo/screen replay rejected). Please retake live.',
        };
      }
      if (providerStatus === 'SUCCESS' && isLive === true && !isSandbox) {
        return {
          configured: true,
          provider: 'cashfree_face_liveness',
          environment: env,
          isSandbox: false,
          status: 'verified',
          providerStatus,
          isLive: true,
          livenessScore: score,
          message: 'Live selfie verified by anti-spoofing provider.',
        };
      }
      return {
        configured: true,
        provider: 'cashfree_face_liveness',
        environment: env,
        isSandbox,
        status: 'manual_review_required',
        providerStatus,
        isLive: isLive === true ? true : null,
        livenessScore: score,
        message: isSandbox
          ? 'Sandbox liveness check completed (not valid for production KYC approval). Queued for review.'
          : 'Liveness result requires manual review.',
      };
    } catch {
      this.logger.warn('Cashfree face-liveness request failed or timed out.');
      return {
        configured: true,
        provider: 'cashfree_face_liveness',
        environment: env,
        isSandbox,
        status: 'manual_review_required',
        providerStatus: 'TIMEOUT_OR_ERROR',
        isLive: null,
        livenessScore: null,
        message: 'Automated liveness check timed out. Queued for manual review.',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Calls Cashfree Secure ID Face Match (POST /face-match) comparing live selfie vs ID photo.
   * Never logs image bytes or raw similarity payloads.
   */
  async compareFaceMatch(
    verificationId: string,
    image1Bytes: Buffer,
    image2Bytes: Buffer,
    mime1 = 'image/jpeg',
    mime2 = 'image/jpeg',
  ): Promise<CashfreeFaceMatchResult> {
    if (!this.hasConfig()) {
      return {
        configured: false,
        provider: 'manual_review',
        environment: null,
        isSandbox: true,
        matched: null,
        score: null,
        message: 'Cashfree Face Match is not configured on this server.',
      };
    }
    const env = this.getEnvironment();
    const isSandbox = env === 'sandbox';
    const thresholdRaw = Number(process.env.FACE_MATCH_THRESHOLD);
    const threshold = Number.isFinite(thresholdRaw) && thresholdRaw > 0 && thresholdRaw <= 1 ? thresholdRaw : 0.75;

    const form = new FormData();
    form.append('verification_id', verificationId.slice(0, 50));
    form.append('image_1', new Blob([new Uint8Array(image1Bytes)], { type: mime1 || 'image/jpeg' }), 'selfie.jpg');
    form.append('image_2', new Blob([new Uint8Array(image2Bytes)], { type: mime2 || 'image/jpeg' }), 'id.jpg');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.getBaseUrl()}/face-match`, {
        method: 'POST',
        headers: {
          'x-client-id': process.env.CASHFREE_SECURE_ID_CLIENT_ID!.trim(),
          'x-client-secret': process.env.CASHFREE_SECURE_ID_CLIENT_SECRET!.trim(),
          'x-api-version': (process.env.CASHFREE_SECURE_ID_API_VERSION || '2024-12-01').trim(),
        },
        body: form,
        signal: controller.signal,
      });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          configured: true,
          provider: 'cashfree_face_match',
          environment: env,
          isSandbox,
          matched: null,
          score: null,
          message: 'Face match provider is temporarily unavailable. Queued for manual review.',
        };
      }
      const score =
        typeof json?.face_match_score === 'number' && Number.isFinite(json.face_match_score)
          ? json.face_match_score
          : null;
      const resultStr = String(json?.face_match_result || '').toUpperCase();
      const matched =
        resultStr === 'YES' && (score === null || score >= threshold)
          ? true
          : resultStr === 'NO' || (score !== null && score < threshold)
            ? false
            : null;
      return {
        configured: true,
        provider: 'cashfree_face_match',
        environment: env,
        isSandbox,
        matched,
        score,
        message: isSandbox
          ? 'Sandbox face match completed (does not approve production KYC).'
          : matched === true
            ? 'Live selfie matched ID photo.'
            : matched === false
              ? 'Live selfie did not match ID photo clearly. Queued for retry or manual review.'
              : 'Face match requires manual review.',
      };
    } catch {
      return {
        configured: true,
        provider: 'cashfree_face_match',
        environment: env,
        isSandbox,
        matched: null,
        score: null,
        message: 'Face match check timed out. Queued for manual review.',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
