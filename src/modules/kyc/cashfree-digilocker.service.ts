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
}
