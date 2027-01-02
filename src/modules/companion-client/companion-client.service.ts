import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as crypto from 'crypto';

@Injectable()
export class CompanionClientService {
  private readonly logger = new Logger(CompanionClientService.name);
  private readonly companionsCache = new Map<string, { data: any; expiresAt: number }>();
  private readonly companionDetailCache = new Map<string, { data: any; expiresAt: number }>();
  private readonly campaignsCache = new Map<string, { data: any; expiresAt: number }>();
  private readonly inFlightCompanions = new Map<string, Promise<any>>();
  private readonly inFlightCompanionDetail = new Map<string, Promise<any>>();
  private readonly inFlightCampaigns = new Map<string, Promise<any>>();
  private inFlightMasterBundle: Promise<any> | null = null;
  private readonly maxCacheEntries = 200;

  private cloneCached<T>(value: T): T {
    if (value === null || value === undefined || typeof value !== 'object') {
      return value;
    }
    try {
      if (typeof structuredClone === 'function') {
        return structuredClone(value);
      }
      return JSON.parse(JSON.stringify(value));
    } catch {
      return value;
    }
  }

  private pruneMap(map: Map<string, { data: any; expiresAt: number }>) {
    if (map.size < this.maxCacheEntries) return;
    const now = Date.now();
    for (const [key, entry] of map) {
      if (entry.expiresAt <= now) map.delete(key);
    }
    if (map.size >= this.maxCacheEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
  }

  public clearDiscoveryCache(): void {
    this.companionsCache.clear();
    this.companionDetailCache.clear();
    this.campaignsCache.clear();
    this.logger.log('Discovery and companion cache invalidated.');
  }

  private get companionApiUrl(): string {
    return (process.env.COMPANION_API_URL || 'http://localhost:4001').replace(
      /\/+$/,
      '',
    );
  }

  private normalizeCompanionMediaUrl(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const companionOrigin = this.companionApiUrl.replace(/\/api(\/v\d+)?\/?$/i, '');
    if (trimmed.startsWith('/')) {
      return `${companionOrigin}${trimmed}`;
    }
    if (/^http:\/\/[^/]+\.azurewebsites\.net/i.test(trimmed)) {
      return trimmed.replace(/^http:\/\//i, 'https://');
    }
    if (/^https?:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})(:\d+)?(\/|$)/i.test(trimmed)) {
      return trimmed.replace(/^https?:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})(:\d+)?/i, companionOrigin);
    }
    return trimmed;
  }

  private normalizeCompanionRecordMedia(record: any): any {
    if (!record || typeof record !== 'object') return record;
    const next = { ...record };
    if (typeof next.photoUrl === 'string') {
      next.photoUrl = this.normalizeCompanionMediaUrl(next.photoUrl) || next.photoUrl;
    }
    if (typeof next.avatar === 'string') {
      next.avatar = this.normalizeCompanionMediaUrl(next.avatar) || next.avatar;
    }
    if (Array.isArray(next.photos)) {
      next.photos = next.photos.map((p: any) =>
        typeof p === 'string'
          ? this.normalizeCompanionMediaUrl(p) || p
          : p && typeof p === 'object' && typeof p.url === 'string'
            ? { ...p, url: this.normalizeCompanionMediaUrl(p.url) || p.url }
            : p,
      );
    }
    if (Array.isArray(next.galleryPhotos)) {
      next.galleryPhotos = next.galleryPhotos.map((p: any) =>
        typeof p === 'string'
          ? this.normalizeCompanionMediaUrl(p) || p
          : p && typeof p === 'object' && typeof p.url === 'string'
            ? { ...p, url: this.normalizeCompanionMediaUrl(p.url) || p.url }
            : p,
      );
    }
    return next;
  }

  private normalizeCompanionMediaPayload(payload: any): any {
    if (!payload || typeof payload !== 'object') return payload;
    if (Array.isArray(payload)) {
      return payload.map((item) => this.normalizeCompanionRecordMedia(item));
    }
    if (Array.isArray(payload.companions)) {
      return {
        ...payload,
        companions: payload.companions.map((item: any) => this.normalizeCompanionRecordMedia(item)),
      };
    }
    if (Array.isArray(payload.items)) {
      return {
        ...payload,
        items: payload.items.map((item: any) => this.normalizeCompanionRecordMedia(item)),
      };
    }
    return this.normalizeCompanionRecordMedia(payload);
  }

  private get adminApiUrl(): string {
    return (process.env.ADMIN_API_URL || 'http://localhost:4000').replace(
      /\/+$/,
      '',
    );
  }

  private get internalSecret(): string {
    return process.env.INTERNAL_SERVICE_SECRET || '';
  }

  private getHeaders(correlationId?: string): Record<string, string> {
    if (!this.internalSecret) {
      throw new ServiceUnavailableException(
        'Inter-service authentication is not configured.',
      );
    }

    return {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Internal-Service-Key': this.internalSecret,
      'X-Correlation-Id': correlationId || crypto.randomUUID(),
    };
  }

  clearCompanionsCache() {
    this.companionsCache.clear();
    this.companionDetailCache.clear();
  }

  invalidateCompanionDetailCache(companionId?: string) {
    if (companionId) {
      this.companionDetailCache.delete(companionId);
    } else {
      this.companionDetailCache.clear();
      this.companionsCache.clear();
    }
  }

  // ── GET /api/v1/internal/companions ─────────────────────────────────────────
  async getCompanions(filter?: Record<string, any>) {
    const cacheKey = JSON.stringify(filter || {});
    const cached = this.companionsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return this.cloneCached(cached.data);
    }
    const existing = this.inFlightCompanions.get(cacheKey);
    if (existing) return existing.then((res) => this.cloneCached(res));

    const correlationId = crypto.randomUUID();
    const primaryUrl = new URL(
      `${this.companionApiUrl}/api/v1/internal/companions`,
    );
    if (filter) {
      Object.entries(filter).forEach(([k, v]) => {
        if (v !== undefined && v !== null && v !== '') {
          primaryUrl.searchParams.append(k, String(v));
        }
      });
    }

    const request = (async () => {
      try {
        const res = await fetch(primaryUrl.toString(), {
          headers: this.getHeaders(correlationId),
          signal: AbortSignal.timeout(12000),
        });

        if (!res.ok) {
          throw new ServiceUnavailableException(
            `Companion service responded with status ${res.status}.`,
          );
        }

        const json = await res.json();
        const result = this.normalizeCompanionMediaPayload(json.data !== undefined ? json.data : json);
        this.pruneMap(this.companionsCache);
        this.companionsCache.set(cacheKey, { data: result, expiresAt: Date.now() + 45_000 });
        return this.cloneCached(result);
      } catch (err: any) {
        this.logger.warn(
          `[CompanionClient] [${correlationId}] Connection/timeout error fetching companions: ${err.message}`,
        );
        if (err instanceof ServiceUnavailableException) throw err;
        throw new ServiceUnavailableException(
          'Companion discovery is unavailable.',
        );
      } finally {
        this.inFlightCompanions.delete(cacheKey);
      }
    })();

    this.inFlightCompanions.set(cacheKey, request);
    return request;
  }

  // ── GET /api/v1/internal/companions/:id ─────────────────────────────────────
  async getCompanionById(companionId: string) {
    const cached = this.companionDetailCache.get(companionId);
    if (cached && cached.expiresAt > Date.now()) {
      return this.cloneCached(cached.data);
    }
    const existing = this.inFlightCompanionDetail.get(companionId);
    if (existing) return existing.then((res) => this.cloneCached(res));

    const correlationId = crypto.randomUUID();
    const primaryUrl = `${this.companionApiUrl}/api/v1/internal/companions/${encodeURIComponent(companionId)}`;

    const request = (async () => {
      try {
        const res = await fetch(primaryUrl, {
          headers: this.getHeaders(correlationId),
          signal: AbortSignal.timeout(12000),
        });

        if (res.status === 404) {
          throw new NotFoundException(`Companion ${companionId} not found`);
        }
        if (!res.ok) {
          throw new Error(
            `Companion service responded with status ${res.status}`,
          );
        }

        const json = await res.json();
        const result = this.normalizeCompanionMediaPayload(json.data !== undefined ? json.data : json);
        this.pruneMap(this.companionDetailCache);
        this.companionDetailCache.set(companionId, { data: result, expiresAt: Date.now() + 60_000 });
        return this.cloneCached(result);
      } catch (err: any) {
        if (
          err instanceof NotFoundException ||
          err instanceof ServiceUnavailableException
        ) {
          throw err;
        }
        this.logger.warn(
          `[CompanionClient] [${correlationId}] Error fetching companion ${companionId}: ${err.message}`,
        );
        throw new ServiceUnavailableException(
          'Companion profile service is unavailable.',
        );
      } finally {
        this.inFlightCompanionDetail.delete(companionId);
      }
    })();

    this.inFlightCompanionDetail.set(companionId, request);
    return request;
  }

  // ── GET /api/v1/internal/companions/:id/availability ────────────────────────
  async getCompanionAvailability(
    companionId: string,
    query?: { startDate?: string; days?: number; durationHours?: number; bookingMode?: string },
  ) {
    const correlationId = crypto.randomUUID();
    const url = new URL(
      `${this.companionApiUrl}/api/v1/internal/companions/${encodeURIComponent(companionId)}/availability`,
    );
    if (query?.startDate) url.searchParams.set('startDate', query.startDate);
    if (query?.days) url.searchParams.set('days', String(query.days));
    if (query?.bookingMode) url.searchParams.set('bookingMode', query.bookingMode);
    if (query?.durationHours) url.searchParams.set('durationHours', String(query.durationHours));

    try {
      const res = await fetch(url.toString(), {
        headers: this.getHeaders(correlationId),
        signal: AbortSignal.timeout(12000),
      });
      if (res.status === 404) {
        throw new NotFoundException(`Companion ${companionId} not found`);
      }
      if (!res.ok) {
        throw new Error(`Companion availability responded with status ${res.status}`);
      }
      const json: any = await res.json();
      return json?.data !== undefined ? json.data : json;
    } catch (err: any) {
      if (
        err instanceof NotFoundException ||
        err instanceof ServiceUnavailableException
      ) {
        throw err;
      }
      this.logger.warn(
        `[CompanionClient] [${correlationId}] Error fetching availability for ${companionId}: ${err.message}`,
      );
      throw new ServiceUnavailableException(
        'Companion availability service is unavailable.',
      );
    }
  }

  // ── GET /api/internal/announcements/customers/active ───────────────────────
  async getCampaigns(customerCity?: string) {
    const normalizedCity = customerCity?.trim().toLowerCase() || '';
    const cacheKey = normalizedCity || '__all__';
    const cached = this.campaignsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
    const existing = this.inFlightCampaigns.get(cacheKey);
    if (existing) return existing;

    const correlationId = crypto.randomUUID();
    const request = (async () => {
    try {
      const url = new URL(
        `${this.adminApiUrl}/api/internal/announcements/customers/active`,
      );
      if (normalizedCity && normalizedCity.length <= 200) {
        url.searchParams.set('city', customerCity!.trim());
      }
      const res = await fetch(url.toString(), {
        headers: this.getHeaders(correlationId),
        signal: AbortSignal.timeout(12000),
        redirect: 'error',
      });
      if (!res.ok) {
        throw new Error(
          `Admin announcement service responded with status ${res.status}`,
        );
      }

      const payload: unknown = await res.json();
      const envelope =
        payload && typeof payload === 'object'
          ? (payload as Record<string, unknown>)
          : {};
      const list = Array.isArray(payload)
        ? payload
        : Array.isArray(envelope.data)
          ? envelope.data
          : Array.isArray(envelope.announcements)
            ? envelope.announcements
            : null;
      if (!list)
        throw new Error(
          'Admin announcement service returned an invalid payload',
        );

      const now = Date.now();
      const campaigns = list
        .filter(
          (item: unknown): item is Record<string, unknown> =>
            !!item && typeof item === 'object' && !Array.isArray(item),
        )
        .filter((announcement) => {
          if (typeof announcement.id !== 'string' || !announcement.id.trim())
            return false;
          if (announcement.isPublished !== true) return false;
          if (
            !['ALL', 'CUSTOMERS'].includes(String(announcement.targetAudience))
          ) {
            if (
              announcement.targetAudience !== 'CITY_SPECIFIC' ||
              !normalizedCity ||
              normalizedCity.length > 200 ||
              typeof announcement.targetCity !== 'string' ||
              announcement.targetCity.trim().toLowerCase() !== normalizedCity
            )
              return false;
          }
          const publishedAt =
            typeof announcement.publishedAt === 'string'
              ? Date.parse(announcement.publishedAt)
              : NaN;
          if (!Number.isFinite(publishedAt) || publishedAt > now) return false;
          if (announcement.scheduledFor) {
            const scheduledFor =
              typeof announcement.scheduledFor === 'string'
                ? Date.parse(announcement.scheduledFor)
                : NaN;
            if (!Number.isFinite(scheduledFor) || scheduledFor > now)
              return false;
          }
          if (
            announcement.expiresAt !== null &&
            announcement.expiresAt !== undefined
          ) {
            const expiresAt =
              typeof announcement.expiresAt === 'string'
                ? Date.parse(announcement.expiresAt)
                : NaN;
            if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;
          }
          const title = this.campaignText(announcement.title);
          const message = this.campaignText(announcement.message);
          if (typeof title !== 'string' || !title.trim()) return false;
          if (typeof message !== 'string' || !message.trim()) return false;
          return true;
        })
        .map((announcement) => ({
          id: announcement.id as string,
          title: this.campaignText(announcement.title),
          message: this.campaignText(announcement.message),
          category:
            typeof announcement.category === 'string'
              ? announcement.category
              : 'GENERAL',
          publishedAt: announcement.publishedAt as string,
          expiresAt:
            (announcement.expiresAt as string | null | undefined) ?? null,
        }));

      const result = { success: true, campaigns };
      this.pruneMap(this.campaignsCache);
      this.campaignsCache.set(cacheKey, { data: result, expiresAt: Date.now() + 60_000 });
      return result;
    } catch (err: unknown) {
      this.logger.warn(
        '[CompanionClient] Admin announcement service unavailable',
      );
      if (err instanceof ServiceUnavailableException) throw err;
      throw new ServiceUnavailableException(
        'Campaigns are temporarily unavailable.',
      );
    } finally {
      this.inFlightCampaigns.delete(cacheKey);
    }
    })();

    this.inFlightCampaigns.set(cacheKey, request);
    return request;
  }

  private campaignText(value: unknown): string {
    if (typeof value === 'string') return value;
    if (
      value &&
      typeof value === 'object' &&
      'en' in value &&
      typeof value.en === 'string'
    ) {
      return value.en;
    }
    return '';
  }

  // ── POST /api/v1/internal/booking-requests ──────────────────────────────────
  async createBookingRequest(payload: any) {
    const correlationId = crypto.randomUUID();
    const endpoint = `${this.companionApiUrl}/api/v1/internal/companion/requests`;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: this.getHeaders(correlationId),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12000),
    });

    if (res.status === 409) {
      const errJson = await res.json().catch(() => ({}));
      throw new ConflictException(
        errJson.message ||
          'Companion has an overlapping active session for this time slot (409 Conflict)',
      );
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      this.logger.warn(
        `[CompanionClient] [${correlationId}] Failed to dispatch booking request: ${res.status} - ${errText}`,
      );
      throw new Error(`Companion service failed with status ${res.status}: ${errText}`);
    }

    return await res.json();
  }

  async modifyBookingRequest(
    bookingId: string,
    payload: Record<string, unknown>,
  ) {
    const correlationId = crypto.randomUUID();
    const endpoint = `${this.companionApiUrl}/api/v1/internal/companion/requests/${encodeURIComponent(bookingId)}`;
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'PATCH',
        headers: this.getHeaders(correlationId),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
        redirect: 'error',
      });
    } catch {
      this.logger.warn(
        `[CompanionClient] [${correlationId}] Booking change could not reach Companion Backend.`,
      );
      throw new ServiceUnavailableException(
        'Companion booking update is unavailable. No change was accepted.',
      );
    }
    if (response.status === 409) {
      throw new ConflictException(
        'The Companion already accepted or closed this request. Refresh the booking and try again.',
      );
    }
    if (!response.ok) {
      this.logger.warn(
        `[CompanionClient] [${correlationId}] Companion booking update returned status ${response.status}.`,
      );
      throw new ServiceUnavailableException(
        'Companion booking update was not accepted.',
      );
    }
    return response.json();
  }

  async respondToCounterOffer(
    bookingId: string,
    action: 'accept' | 'decline',
  ): Promise<Record<string, any>> {
    const correlationId = crypto.randomUUID();
    const endpoint = `${this.companionApiUrl}/api/v1/internal/companion/requests/${encodeURIComponent(bookingId)}/counter-response`;
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: this.getHeaders(correlationId),
        body: JSON.stringify({ action }),
        signal: AbortSignal.timeout(12000),
        redirect: 'error',
      });
    } catch {
      this.logger.warn(
        `[CompanionClient] [${correlationId}] Counter-offer response could not reach Companion Backend.`,
      );
      throw new ServiceUnavailableException(
        'Companion counter-offer service is unavailable. No response was recorded.',
      );
    }
    if (response.status === 404) {
      throw new NotFoundException('Counter offer not found or already handled.');
    }
    if (response.status === 409) {
      throw new ConflictException('Counter offer was already handled. Refresh the booking.');
    }
    if (!response.ok) {
      this.logger.warn(
        `[CompanionClient] [${correlationId}] Counter-offer response returned status ${response.status}.`,
      );
      throw new ServiceUnavailableException(
        'Companion did not confirm the counter-offer response.',
      );
    }
    const payload: unknown = await response.json();
    if (!payload || typeof payload !== 'object') {
      throw new ServiceUnavailableException(
        'Companion returned an invalid counter-offer response.',
      );
    }
    const envelope = payload as Record<string, unknown>;
    const data = envelope.data && typeof envelope.data === 'object'
      ? envelope.data as Record<string, any>
      : envelope;
    return data;
  }

  // ── POST /api/v1/internal/companions/:id/reviews ───────────────────────────
  async syncReviewToCompanion(companionId: string, payload: any) {
    const correlationId = crypto.randomUUID();
    const endpoint = `${this.companionApiUrl}/api/v1/internal/companions/${encodeURIComponent(companionId)}/reviews`;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: this.getHeaders(correlationId),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
        redirect: 'error',
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const body: unknown = await res.json();
      if (!body || typeof body !== 'object') throw new Error('Invalid response');
      const envelope = body as Record<string, unknown>;
      const data = envelope.data && typeof envelope.data === 'object'
        ? envelope.data as Record<string, unknown>
        : envelope;
      if (data.success === false) throw new Error('Rejected response');
      return data;
    } catch {
      this.logger.warn(
        `[CompanionClient] [${correlationId}] Review sync to Companion failed.`,
      );
      throw new ServiceUnavailableException('Companion review sync did not complete.');
    }
  }

  // ── POST /api/internal/bookings/sync (Admin Backend) ───────────────────────
  async syncBookingToAdmin(payload: any) {
    const correlationId = crypto.randomUUID();
    const endpoint = `${this.adminApiUrl}/api/internal/bookings/sync`;
    const maxAttempts = 2;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: this.getHeaders(correlationId),
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(12000),
        });
        if (!res.ok) {
          const isTransient = res.status === 429 || res.status >= 500;
          if (isTransient && attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
          const errBody = await res.text().catch(() => '');
          this.logger.warn(
            `[CompanionClient] [${correlationId}] Failed to sync booking to admin: ${res.status}${errBody ? ` - ${errBody}` : ''}`,
          );
          return { success: false, synced: false, status: res.status };
        }
        return await res.json().catch(() => ({ success: true, synced: true }));
      } catch (e: any) {
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        this.logger.warn(
          `[CompanionClient] [${correlationId}] Error syncing booking to admin: ${e.message}`,
        );
        return { success: false, synced: false, error: 'network_error' };
      }
    }
    return { success: false, synced: false };
  }

  // ── POST /api/internal/reviews/sync (Admin Backend) ────────────────────────
  async syncReviewToAdmin(payload: any) {
    const correlationId = crypto.randomUUID();
    const endpoint = `${this.adminApiUrl}/api/internal/reviews/sync`;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: this.getHeaders(correlationId),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
        redirect: 'error',
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const body: unknown = await res.json();
      if (!body || typeof body !== 'object') throw new Error('Invalid response');
      const envelope = body as Record<string, unknown>;
      const data = envelope.data && typeof envelope.data === 'object'
        ? envelope.data as Record<string, unknown>
        : envelope;
      if (data.success === false) throw new Error('Rejected response');
      return data;
    } catch {
      this.logger.warn(
        `[CompanionClient] [${correlationId}] Review sync to Admin failed.`,
      );
      throw new ServiceUnavailableException('Admin review sync did not complete.');
    }
  }

  private cachedMasterBundle: any = null;
  private cachedMasterBundleExpiresAt = 0;
  private readonly masterBundleTtlMs = 60_000;

  getCachedMasterBundle(): any {
    return this.cachedMasterBundle;
  }

  // ── GET /api/internal/master-data/bundle (Admin Backend) ─────────────────────
  async getMasterDataBundle(refresh?: boolean) {
    const now = Date.now();
    if (!refresh && this.cachedMasterBundle && this.cachedMasterBundleExpiresAt > now) {
      return this.cachedMasterBundle;
    }
    if (!refresh && this.inFlightMasterBundle) {
      return this.inFlightMasterBundle;
    }

    const correlationId = crypto.randomUUID();
    const endpoint = `${this.adminApiUrl}/api/internal/master-data/bundle`;
    const request = (async () => {
      try {
        const res = await fetch(endpoint, {
          headers: this.getHeaders(correlationId),
          signal: AbortSignal.timeout(12000),
        });
        if (!res.ok) return this.cachedMasterBundle;
        const body: any = await res.json().catch(() => null);
        const data = body?.data || body || null;
        if (data) {
          this.cachedMasterBundle = data;
          this.cachedMasterBundleExpiresAt = Date.now() + this.masterBundleTtlMs;
        }
        return data ?? this.cachedMasterBundle;
      } catch {
        return this.cachedMasterBundle;
      } finally {
        this.inFlightMasterBundle = null;
      }
    })();
    if (!refresh) this.inFlightMasterBundle = request;
    return request;
  }

  // ── POST /api/v1/internal/sessions/:bookingId/complete (Companion Backend) ──
  async completeSession(bookingId: string, payload?: { tip?: number; notes?: string }) {
    const correlationId = crypto.randomUUID();
    const endpoint = `${this.companionApiUrl}/api/v1/internal/sessions/${encodeURIComponent(bookingId)}/complete`;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: this.getHeaders(correlationId),
        body: JSON.stringify(payload || {}),
        signal: AbortSignal.timeout(12000),
        redirect: 'error',
      });
      if (res.status === 404) throw new NotFoundException('Companion session not found.');
      if (!res.ok) {
        throw new ServiceUnavailableException('Companion Backend did not confirm session completion.');
      }
      const body: unknown = await res.json();
      if (!body || typeof body !== 'object') {
        throw new ServiceUnavailableException('Companion Backend returned an invalid completion response.');
      }
      const envelope = body as Record<string, unknown>;
      const result = envelope.data && typeof envelope.data === 'object'
        ? envelope.data as Record<string, any>
        : envelope;
      if (result.success !== true || result.session?.status !== 'completed') {
        throw new ServiceUnavailableException('Companion Backend did not confirm session completion.');
      }
      this.logger.log(`[CompanionClient] [${correlationId}] Companion confirmed session completion.`);
      return result;
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof ServiceUnavailableException) {
        this.logger.warn(`[CompanionClient] [${correlationId}] Session completion was not confirmed.`);
        throw error;
      }
      this.logger.warn(`[CompanionClient] [${correlationId}] Session completion request failed.`);
      throw new ServiceUnavailableException('Companion Backend did not confirm session completion. No customer status was changed.');
    }
  }

  // ── POST /api/v1/internal/sessions/:bookingId/extend (Companion Backend) ────
  async extendSession(_bookingId: string, _extraMinutes: number) {
    throw new ServiceUnavailableException(
      'Direct unverified session extension is disabled. Use the approval + verified payment extension flow.',
    );
  }

  // ── POST /api/v1/internal/sessions/:bookingId/extensions/notify ────────────
  async notifySessionExtension(
    bookingId: string,
    payload: {
      extensionId: string;
      status: string;
      extraMinutes: number;
      priceAmount: number;
      companionEarning: number;
      currentEndTime: string;
      proposedEndTime: string;
      expiresAt: string;
      customerId: string;
      customerInitials?: string;
      declineReason?: string | null;
      event?: 'requested' | 'cancelled' | 'expired' | 'payment_pending' | 'payment_failed';
    },
  ) {
    const correlationId = crypto.randomUUID();
    const endpoint = `${this.companionApiUrl}/api/v1/internal/sessions/${encodeURIComponent(bookingId)}/extensions/notify`;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: this.getHeaders(correlationId),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        this.logger.warn(`[CompanionClient] [${correlationId}] Extension notify returned ${res.status}`);
        return { synced: false, status: res.status };
      }
      const json = await res.json().catch(() => ({}));
      return { synced: true, ...(json?.data ?? json) };
    } catch (e: any) {
      this.logger.warn(`[CompanionClient] [${correlationId}] Extension notify S2S error: ${e.message}`);
      return { synced: false };
    }
  }

  // ── POST /api/v1/internal/sessions/:bookingId/extensions/apply-paid ────────
  async applyPaidSessionExtension(
    bookingId: string,
    payload: {
      extensionId: string;
      extraMinutes: number;
      companionEarning: number;
      endsAt: string;
      totalMinutes: number;
      extensionMinutes: number;
      paymentId: string;
      paidAt: string;
      version: number;
    },
  ) {
    const correlationId = crypto.randomUUID();
    const endpoint = `${this.companionApiUrl}/api/v1/internal/sessions/${encodeURIComponent(bookingId)}/extensions/apply-paid`;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: this.getHeaders(correlationId),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        this.logger.warn(`[CompanionClient] [${correlationId}] Apply paid extension returned ${res.status}`);
        return { synced: false, status: res.status };
      }
      const json = await res.json().catch(() => ({}));
      return { synced: true, ...(json?.data ?? json) };
    } catch (e: any) {
      this.logger.warn(`[CompanionClient] [${correlationId}] Apply paid extension S2S error: ${e.message}`);
      return { synced: false };
    }
  }

  // ── POST /api/v1/internal/sessions/:bookingId/tip (Companion Backend) ───────
  async creditTip(bookingId: string, amount: number) {
    const correlationId = crypto.randomUUID();
    const endpoint = `${this.companionApiUrl}/api/v1/internal/sessions/${encodeURIComponent(bookingId)}/tip`;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: this.getHeaders(correlationId),
        body: JSON.stringify({ amount }),
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        this.logger.warn(`[CompanionClient] [${correlationId}] Tip S2S sync returned ${res.status}`);
        return null;
      }
      return await res.json().catch(() => ({}));
    } catch (e: any) {
      this.logger.warn(`[CompanionClient] [${correlationId}] Tip S2S sync error: ${e.message}`);
      return null;
    }
  }

  // ── POST /api/internal/tickets/sync (Admin Backend) ─────────────────────────
  async syncTicketToAdmin(payload: {
    ticketId: string;
    userId: string;
    userName?: string;
    userType: 'CUSTOMER';
    categoryCode: string;
    subject: string;
    message: string;
    priority?: string;
  }) {
    const correlationId = crypto.randomUUID();
    const endpoint = `${this.adminApiUrl}/api/internal/tickets/sync`;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: this.getHeaders(correlationId),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        this.logger.warn(
          `[CompanionClient] [${correlationId}] Ticket sync to Admin returned ${res.status}`,
        );
        return false;
      }
      return true;
    } catch (err: any) {
      this.logger.warn(
        `[CompanionClient] [${correlationId}] Ticket sync to Admin error: ${err.message}`,
      );
      return false;
    }
  }

  // ── POST /api/internal/tickets/:id/messages/sync (Admin Backend) ───────────
  async syncTicketMessageToAdmin(
    ticketId: string,
    payload: {
      senderId: string;
      senderType: 'CUSTOMER';
      message: string;
    },
  ) {
    const correlationId = crypto.randomUUID();
    const endpoint = `${this.adminApiUrl}/api/internal/tickets/${encodeURIComponent(ticketId)}/messages/sync`;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: this.getHeaders(correlationId),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        this.logger.warn(
          `[CompanionClient] [${correlationId}] Ticket message sync to Admin returned ${res.status}`,
        );
        return false;
      }
      return true;
    } catch (err: any) {
      this.logger.warn(
        `[CompanionClient] [${correlationId}] Ticket message sync to Admin error: ${err.message}`,
      );
      return false;
    }
  }

  // ── POST /api/v1/internal/companion/requests/:bookingId/cancel ───────────
  async cancelBookingRequest(bookingId: string, reason?: string) {
    const correlationId = crypto.randomUUID();
    const endpoint = `${this.companionApiUrl}/api/v1/internal/companion/requests/${encodeURIComponent(bookingId)}/cancel`;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: this.getHeaders(correlationId),
        body: JSON.stringify({ reason }),
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        this.logger.warn(
          `[CompanionClient] [${correlationId}] Companion booking cancel sync returned ${res.status}`,
        );
        return false;
      }
      return true;
    } catch (err: any) {
      this.logger.warn(
        `[CompanionClient] [${correlationId}] Companion booking cancel sync error: ${err.message}`,
      );
      return false;
    }
  }

  // ── POST /api/internal/disputes/sync (Admin Backend) ─────────────────────
  async syncDisputeToAdmin(payload: {
    bookingId: string;
    raisedBy: 'CUSTOMER' | 'COMPANION';
    reason?: string;
    description: string;
    evidenceUrls?: string[];
  }) {
    const correlationId = crypto.randomUUID();
    const endpoint = `${this.adminApiUrl}/api/internal/disputes/sync`;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: this.getHeaders(correlationId),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        this.logger.warn(
          `[CompanionClient] [${correlationId}] Dispute sync to Admin returned ${res.status}`,
        );
        return false;
      }
      return true;
    } catch (err: any) {
      this.logger.warn(
        `[CompanionClient] [${correlationId}] Dispute sync to Admin error: ${err.message}`,
      );
      return false;
    }
  }

  // ── POST /api/internal/legal-consents/sync (Admin Backend) ─────────────────
  async syncLegalConsentToAdmin(
    payload: {
      userId: string;
      userType: 'CUSTOMER';
      userName?: string;
      userPhone?: string;
      policies: Array<{ policyId?: string; docKey?: string; version?: string }>;
      acceptedAt: string;
      ipAddress?: string;
      userAgent?: string;
      requestId?: string;
      idempotencyKey?: string;
    },
  ) {
    if (!this.adminApiUrl || !this.internalSecret) {
      throw new ServiceUnavailableException('Admin legal audit integration is not configured.');
    }
    const correlationId = payload.requestId || crypto.randomUUID();
    const endpoint = `${this.adminApiUrl}/api/internal/legal-consents/sync`;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: this.getHeaders(correlationId),
        body: JSON.stringify({ ...payload, requestId: correlationId }),
        signal: AbortSignal.timeout(12000),
      });
      if (res.status === 409) {
        const body: any = await res.json().catch(() => ({}));
        throw new ConflictException(
          body?.message || 'Published policy version has changed. Please review and accept the latest policies.',
        );
      }
      if (!res.ok) {
        this.logger.warn(
          `[CompanionClient] [${correlationId}] Legal consent sync to Admin returned ${res.status}`,
        );
        throw new ServiceUnavailableException('Admin legal audit trail did not confirm consent.');
      }
      return await res.json().catch(() => ({ success: true }));
    } catch (err: any) {
      if (err instanceof ConflictException || err instanceof ServiceUnavailableException) {
        throw err;
      }
      this.logger.warn(
        `[CompanionClient] [${correlationId}] Legal consent sync to Admin error: ${err?.message || err}`,
      );
      throw new ServiceUnavailableException('Admin legal audit trail is unavailable.');
    }
  }

  // ── POST /api/v1/internal/companion/requests/:bookingId/payment-status ──
  async syncBookingPaymentStatus(
    bookingId: string,
    paymentStatus: 'pending' | 'paid' | 'failed' | 'refunded',
  ) {
    const correlationId = crypto.randomUUID();
    const endpoint = `${this.companionApiUrl}/api/v1/internal/companion/requests/${encodeURIComponent(bookingId)}/payment-status`;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: this.getHeaders(correlationId),
        body: JSON.stringify({ paymentStatus }),
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        this.logger.warn(
          `[CompanionClient] [${correlationId}] Failed to sync payment status for ${bookingId}: ${res.status}`,
        );
        return false;
      }
      return true;
    } catch (err: any) {
      this.logger.warn(
        `[CompanionClient] [${correlationId}] Error syncing payment status to companion backend: ${err?.message || err}`,
      );
      return false;
    }
  }
}
