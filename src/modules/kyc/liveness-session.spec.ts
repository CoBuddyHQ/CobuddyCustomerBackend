import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  LivenessSessionService,
  computeVerifiedAgeEligibility,
  generateRandomizedLivenessChallenges,
} from './liveness-session.service';
import { CashfreeDigiLockerService } from './cashfree-digilocker.service';

describe('Customer LivenessSessionService', () => {
  const svc = new LivenessSessionService();

  it('generates randomized challenges starting with look_straight and ending with hold_center', () => {
    const seq = generateRandomizedLivenessChallenges();
    expect(seq[0]).toBe('look_straight');
    expect(seq[seq.length - 1]).toBe('hold_center');
    expect(seq.length).toBe(5);
    expect(new Set(seq).size).toBe(seq.length);
  });

  it('requires explicit biometric consent before issuing a session nonce', () => {
    expect(() => svc.createSession('cust_1', false)).toThrow(BadRequestException);
  });

  it('binds nonce to authenticated user, rejects wrong user, invalid nonce, and replay', () => {
    const session = svc.createSession('cust_1', true);
    expect(session.frontCameraRequired).toBe(true);
    expect(session.singleCaptureOnly).toBe(true);
    expect(session.isSandbox).toBe(true);

    // Cross-user rejected
    expect(() => svc.consumeSession('cust_2', session.sessionId, session.nonce)).toThrow(ForbiddenException);
    // Bad nonce rejected
    expect(() => svc.consumeSession('cust_1', session.sessionId, 'wrong-nonce')).toThrow(ForbiddenException);
    // Valid first consumption succeeds
    const consumed = svc.consumeSession('cust_1', session.sessionId, session.nonce);
    expect(consumed.consumedAt).not.toBeNull();
    // Replay rejected
    expect(() => svc.consumeSession('cust_1', session.sessionId, session.nonce)).toThrow(BadRequestException);
  });

  it('rejects expired sessions', () => {
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const session = svc.createSession('cust_exp', true);
      nowSpy.mockReturnValue(1_000_000 + 6 * 60 * 1000);
      expect(() => svc.consumeSession('cust_exp', session.sessionId, session.nonce)).toThrow(BadRequestException);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('calculates 18+ eligibility strictly from verified ID DOB', () => {
    const ref = new Date('2026-12-24T00:00:00.000Z');
    expect(computeVerifiedAgeEligibility('2000-01-01', ref)).toEqual({
      ageYears: 26,
      eligible18Plus: true,
      source: 'verified_id_dob',
    });
    expect(computeVerifiedAgeEligibility('2008-12-25', ref)).toEqual({
      ageYears: 17,
      eligible18Plus: false,
      source: 'verified_id_dob',
    });
    expect(computeVerifiedAgeEligibility(null, ref)).toEqual({
      ageYears: null,
      eligible18Plus: null,
      source: 'unavailable',
    });
  });

  it('Cashfree Face Liveness enforces spoof rejection and strict sandbox isolation', async () => {
    const origEnv = { ...process.env };
    const origFetch = global.fetch;
    const cf = new CashfreeDigiLockerService();
    const img = Buffer.from('fake-jpeg-bytes');
    try {
      // Unconfigured returns honest manual_review_required
      delete process.env.CASHFREE_SECURE_ID_CLIENT_ID;
      const off = await cf.verifyFaceLiveness('cb_lv_1', img);
      expect(off.configured).toBe(false);
      expect(off.status).toBe('manual_review_required');

      // Sandbox SUCCESS must NEVER return verified
      process.env.CASHFREE_SECURE_ID_CLIENT_ID = 'test_id';
      process.env.CASHFREE_SECURE_ID_CLIENT_SECRET = 'test_sec';
      process.env.CASHFREE_SECURE_ID_BASE_URL = 'https://sandbox.cashfree.com/verification';
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ status: 'SUCCESS', liveness: true, liveness_score: 0.99 }),
      }) as any;
      const sb = await cf.verifyFaceLiveness('cb_lv_2', img);
      expect(sb.isSandbox).toBe(true);
      expect(sb.status).toBe('manual_review_required');

      // Spoof / replay rejection triggers retake_required
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ status: 'REAL_FACE_NOT_DETECTED', liveness: false, liveness_score: 0.1 }),
      }) as any;
      const spoof = await cf.verifyFaceLiveness('4444_test', img);
      expect(spoof.status).toBe('retake_required');
      expect(spoof.isLive).toBe(false);

      // Multiple faces triggers retake_required
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ status: 'MULTIPLE_FACES_DETECTED', liveness: false }),
      }) as any;
      const multi = await cf.verifyFaceLiveness('2222_test', img);
      expect(multi.status).toBe('retake_required');
    } finally {
      process.env = origEnv;
      global.fetch = origFetch;
    }
  });
});
