import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { RedisService } from '../../common/redis/redis.service';

export type MapsApiBucket = 'places' | 'geocode' | 'routes';

export interface RoutePoint {
  latitude: number;
  longitude: number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const DEFAULT_DEMO_DAILY_LIMIT = 80;
const HARD_DEMO_MAX_DAILY_LIMIT = 95;
const MAX_CACHE_ENTRIES = 300;
const CACHE_TTL_MS: Record<MapsApiBucket, number> = {
  places: 10 * 60 * 1000,
  geocode: 24 * 60 * 60 * 1000,
  routes: 5 * 60 * 1000,
};

export function decodePolyline(encoded: string): RoutePoint[] {
  if (!encoded || typeof encoded !== 'string') return [];
  const points: RoutePoint[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < encoded.length) {
    let result = 0;
    let shift = 0;
    let b: number;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < encoded.length);
    const dlat = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
    lat += dlat;

    result = 0;
    shift = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < encoded.length);
    const dlng = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
    lng += dlng;

    points.push({ latitude: Number((lat / 1e5).toFixed(6)), longitude: Number((lng / 1e5).toFixed(6)) });
  }
  return points;
}

export function isValidLatLng(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

export function buildExternalDirectionsUrl(
  destLat: number,
  destLng: number,
  travelMode: 'driving' | 'walking' | 'transit' = 'driving',
  originLat?: number,
  originLng?: number,
): string {
  const params = new URLSearchParams({
    api: '1',
    destination: `${destLat},${destLng}`,
    travelmode: travelMode,
  });
  if (isValidLatLng(originLat, originLng)) {
    params.set('origin', `${originLat},${originLng}`);
  }
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

@Injectable()
export class MapsService {
  private readonly logger = new Logger(MapsService.name);
  private readonly timeoutMs = 8_000;
  private readonly cache = new Map<string, CacheEntry<any>>();
  private readonly dailyCounters = new Map<string, number>();

  constructor(@Optional() private readonly redisService?: RedisService) {}

  private getUtcDay(): string {
    return new Date().toISOString().slice(0, 10);
  }

  private getApiKey(): string {
    return (process.env.GOOGLE_MAPS_SERVER_API_KEY || process.env.GOOGLE_MAPS_API_KEY || '').trim();
  }

  getMode(): 'demo' | 'production' | 'disabled' {
    const raw = (process.env.GOOGLE_MAPS_MODE || '').trim().toLowerCase();
    const isProd = process.env.NODE_ENV === 'production';
    const hasKey = Boolean(this.getApiKey());
    if (!hasKey || raw === 'disabled') return 'disabled';
    if (raw === 'demo') return isProd ? 'disabled' : 'demo';
    if (raw === 'production') return isProd ? 'production' : 'demo';
    // Safe default: never assume production billing automatically outside explicit prod config.
    return isProd ? 'disabled' : 'demo';
  }

  getDailyLimit(): number {
    const parsed = Number(process.env.GOOGLE_MAPS_DEMO_DAILY_LIMIT || DEFAULT_DEMO_DAILY_LIMIT);
    const safe = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_DEMO_DAILY_LIMIT;
    return this.getMode() === 'demo' ? Math.min(safe, HARD_DEMO_MAX_DAILY_LIMIT) : safe;
  }

  private getQuotaKey(api: MapsApiBucket): string {
    return `maps:quota:${this.getUtcDay()}:${api}`;
  }

  private async getQuotaUsed(api: MapsApiBucket): Promise<number> {
    const key = this.getQuotaKey(api);
    const fromRedis = await this.redisService?.get?.(key).catch(() => null);
    if (fromRedis !== null && fromRedis !== undefined) {
      const n = Number(fromRedis);
      if (Number.isFinite(n)) return n;
    }
    return this.dailyCounters.get(key) ?? 0;
  }

  private async consumeQuota(api: MapsApiBucket): Promise<{ used: number; limit: number }> {
    const limit = this.getDailyLimit();
    const key = this.getQuotaKey(api);
    const current = await this.getQuotaUsed(api);
    if (current >= limit) {
      throw new HttpException(
        {
          message: `Daily Google Maps ${api} demo quota exhausted (${current}/${limit}). Using fallback mode.`,
          quotaExhausted: true,
          api,
          used: current,
          limit,
          fallback: 'external_maps_url',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    let next = current + 1;
    const redisNext = await (this.redisService as any)?.incrWithTtl?.(key, 90_000).catch(() => null);
    if (typeof redisNext === 'number' && Number.isFinite(redisNext)) {
      next = redisNext;
      if (next > limit) {
        throw new HttpException(
          {
            message: `Daily Google Maps ${api} demo quota exhausted (${next}/${limit}). Using fallback mode.`,
            quotaExhausted: true,
            api,
            used: next,
            limit,
            fallback: 'external_maps_url',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    } else {
      this.dailyCounters.set(key, next);
    }
    return { used: next, limit };
  }

  private readCache<T>(key: string): T | null {
    const hit = this.cache.get(key);
    if (!hit) return null;
    if (Date.now() > hit.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return hit.value as T;
  }

  private writeCache<T>(key: string, api: MapsApiBucket, value: T): void {
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest) this.cache.delete(oldest);
    }
    this.cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS[api] });
  }

  private ensureAvailable(): string {
    const mode = this.getMode();
    const key = this.getApiKey();
    if (mode === 'disabled' || !key) {
      const reason =
        process.env.NODE_ENV === 'production' && (process.env.GOOGLE_MAPS_MODE || '').toLowerCase() === 'demo'
          ? 'Google Maps demo credentials are blocked in production.'
          : 'Google Maps API key is not configured for this environment.';
      throw new ServiceUnavailableException({
        message: reason,
        fallback: 'external_maps_url',
        quotaExhausted: false,
      });
    }
    return key;
  }

  async getStatus() {
    const mode = this.getMode();
    const limit = this.getDailyLimit();
    const [placesUsed, geocodeUsed, routesUsed] = await Promise.all([
      this.getQuotaUsed('places'),
      this.getQuotaUsed('geocode'),
      this.getQuotaUsed('routes'),
    ]);
    return {
      mode,
      configured: mode !== 'disabled',
      isDemo: mode === 'demo',
      nativeAndroidSdkSupported: mode === 'production',
      supportedApis: ['maps_js', 'places_new', 'geocoding_v4', 'routes_v2'],
      dailyLimit: limit,
      quota: {
        places: { used: placesUsed, remaining: Math.max(0, limit - placesUsed) },
        geocode: { used: geocodeUsed, remaining: Math.max(0, limit - geocodeUsed) },
        routes: { used: routesUsed, remaining: Math.max(0, limit - routesUsed) },
      },
      fallback: 'external_maps_url',
    };
  }

  private async fetchWithQuota(api: MapsApiBucket, url: string, init: RequestInit): Promise<any> {
    await this.consumeQuota(api);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        this.logger.warn(`Google Maps ${api} returned HTTP ${res.status}`);
        if (res.status === 429) {
          throw new HttpException(
            {
              message: `Google Maps ${api} upstream quota reached.`,
              quotaExhausted: true,
              api,
              fallback: 'external_maps_url',
            },
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        throw new ServiceUnavailableException({
          message: `Google Maps ${api} request failed (HTTP ${res.status}).`,
          fallback: 'external_maps_url',
        });
      }
      return data;
    } catch (err: any) {
      if (err instanceof HttpException) throw err;
      this.logger.warn(`Google Maps ${api} request timed out or failed.`);
      throw new ServiceUnavailableException({
        message: `Google Maps ${api} unavailable. Using fallback mode.`,
        fallback: 'external_maps_url',
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async autocompletePlaces(input: { query: string; lat?: number; lng?: number; radiusMeters?: number }) {
    const key = this.ensureAvailable();
    const query = String(input?.query || '').trim();
    if (query.length < 2 || query.length > 160) {
      throw new BadRequestException('Search query must be between 2 and 160 characters.');
    }
    const bias = isValidLatLng(input.lat, input.lng)
      ? `${Number(input.lat).toFixed(2)},${Number(input.lng).toFixed(2)}`
      : 'none';
    const cacheKey = `ac:${query.toLowerCase()}:${bias}`;
    const cached = this.readCache<any>(cacheKey);
    if (cached) return { ...cached, cached: true };

    const body: Record<string, unknown> = { input: query, regionCode: 'IN' };
    if (isValidLatLng(input.lat, input.lng)) {
      body.locationBias = {
        circle: {
          center: { latitude: input.lat, longitude: input.lng },
          radius: Math.min(Math.max(Number(input.radiusMeters) || 15_000, 500), 50_000),
        },
      };
    }

    const data = await this.fetchWithQuota('places', 'https://places.googleapis.com/v1/places:autocomplete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key },
      body: JSON.stringify(body),
    });

    const suggestions = Array.isArray(data?.suggestions)
      ? data.suggestions
          .map((s: any) => s?.placePrediction)
          .filter(Boolean)
          .slice(0, 8)
          .map((p: any) => ({
            placeId: String(p.placeId || ''),
            title: String(p.structuredFormat?.mainText?.text || p.text?.text || ''),
            subtitle: String(p.structuredFormat?.secondaryText?.text || ''),
            description: String(p.text?.text || ''),
          }))
      : [];

    const result = { suggestions, provider: 'google_places_new', isDemo: this.getMode() === 'demo' };
    this.writeCache(cacheKey, 'places', result);
    return { ...result, cached: false };
  }

  async searchPlaces(input: { query: string; lat?: number; lng?: number; maxResults?: number }) {
    const key = this.ensureAvailable();
    const query = String(input?.query || '').trim();
    if (query.length < 2 || query.length > 160) {
      throw new BadRequestException('Search query must be between 2 and 160 characters.');
    }
    const maxResultCount = Math.min(Math.max(Number(input.maxResults) || 6, 1), 10);
    const bias = isValidLatLng(input.lat, input.lng)
      ? `${Number(input.lat).toFixed(2)},${Number(input.lng).toFixed(2)}`
      : 'none';
    const cacheKey = `st:${query.toLowerCase()}:${bias}:${maxResultCount}`;
    const cached = this.readCache<any>(cacheKey);
    if (cached) return { ...cached, cached: true };

    const body: Record<string, unknown> = { textQuery: query, maxResultCount, regionCode: 'IN' };
    if (isValidLatLng(input.lat, input.lng)) {
      body.locationBias = {
        circle: {
          center: { latitude: input.lat, longitude: input.lng },
          radius: 15_000,
        },
      };
    }

    const data = await this.fetchWithQuota('places', 'https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location',
      },
      body: JSON.stringify(body),
    });

    const places = Array.isArray(data?.places)
      ? data.places.map((p: any) => ({
          placeId: String(p.id || ''),
          name: String(p.displayName?.text || ''),
          address: String(p.formattedAddress || ''),
          latitude: Number(p.location?.latitude),
          longitude: Number(p.location?.longitude),
        })).filter((p: any) => isValidLatLng(p.latitude, p.longitude))
      : [];

    const result = { places, provider: 'google_places_new', isDemo: this.getMode() === 'demo' };
    this.writeCache(cacheKey, 'places', result);
    return { ...result, cached: false };
  }

  async geocodeAddress(address: string) {
    const key = this.ensureAvailable();
    const cleaned = String(address || '').trim();
    if (cleaned.length < 3 || cleaned.length > 200) {
      throw new BadRequestException('Address must be between 3 and 200 characters.');
    }
    const cacheKey = `gf:${cleaned.toLowerCase()}`;
    const cached = this.readCache<any>(cacheKey);
    if (cached) return { ...cached, cached: true };

    const url = `https://geocode.googleapis.com/v4/geocode/address/${encodeURIComponent(cleaned)}?key=${encodeURIComponent(key)}`;
    const data = await this.fetchWithQuota('geocode', url, {
      method: 'GET',
      headers: { 'X-Goog-FieldMask': 'results.formattedAddress,results.location,results.placeId' },
    });
    const first = Array.isArray(data?.results) ? data.results[0] : null;
    if (!first?.location || !isValidLatLng(first.location.latitude, first.location.longitude)) {
      return { found: false, provider: 'google_geocoding_v4', isDemo: this.getMode() === 'demo', cached: false };
    }
    const result = {
      found: true,
      placeId: String(first.placeId || ''),
      address: String(first.formattedAddress || cleaned),
      latitude: Number(first.location.latitude),
      longitude: Number(first.location.longitude),
      provider: 'google_geocoding_v4',
      isDemo: this.getMode() === 'demo',
    };
    this.writeCache(cacheKey, 'geocode', result);
    return { ...result, cached: false };
  }

  async reverseGeocode(lat: number, lng: number) {
    const key = this.ensureAvailable();
    if (!isValidLatLng(lat, lng)) {
      throw new BadRequestException('Invalid latitude or longitude.');
    }
    const rLat = Number(lat.toFixed(4));
    const rLng = Number(lng.toFixed(4));
    const cacheKey = `gr:${rLat},${rLng}`;
    const cached = this.readCache<any>(cacheKey);
    if (cached) return { ...cached, cached: true };

    const url = `https://geocode.googleapis.com/v4/geocode/location/${rLat},${rLng}?key=${encodeURIComponent(key)}`;
    const data = await this.fetchWithQuota('geocode', url, {
      method: 'GET',
      headers: { 'X-Goog-FieldMask': 'results.formattedAddress,results.placeId,results.addressComponents' },
    });
    const first = Array.isArray(data?.results) ? data.results[0] : null;
    const components: any[] = Array.isArray(first?.addressComponents) ? first.addressComponents : [];
    const pick = (type: string) => components.find((c) => Array.isArray(c?.types) && c.types.includes(type))?.longText || null;
    const result = {
      found: Boolean(first),
      placeId: first?.placeId ? String(first.placeId) : null,
      address: first?.formattedAddress ? String(first.formattedAddress) : `${rLat}, ${rLng}`,
      city: pick('locality') || pick('administrative_area_level_2'),
      area: pick('sublocality_level_1') || pick('sublocality') || pick('neighborhood'),
      state: pick('administrative_area_level_1'),
      provider: 'google_geocoding_v4',
      isDemo: this.getMode() === 'demo',
    };
    this.writeCache(cacheKey, 'geocode', result);
    return { ...result, cached: false };
  }

  async computeRoute(input: {
    originLat: number;
    originLng: number;
    destLat: number;
    destLng: number;
    travelMode?: 'DRIVE' | 'WALK' | 'TRANSIT';
  }) {
    if (!isValidLatLng(input?.originLat, input?.originLng) || !isValidLatLng(input?.destLat, input?.destLng)) {
      throw new BadRequestException('Valid origin and destination coordinates are required.');
    }
    const rawMode = String(input.travelMode || 'DRIVE').toUpperCase();
    const travelMode: 'DRIVE' | 'WALK' | 'TRANSIT' =
      rawMode === 'WALK' ? 'WALK' : rawMode === 'TRANSIT' ? 'TRANSIT' : 'DRIVE';
    const externalUrlMode =
      travelMode === 'WALK' ? 'walking' : travelMode === 'TRANSIT' ? 'transit' : 'driving';
    const externalDirectionsUrl = buildExternalDirectionsUrl(
      input.destLat,
      input.destLng,
      externalUrlMode,
      input.originLat,
      input.originLng,
    );

    const key = this.ensureAvailable();
    const oLat = Number(input.originLat.toFixed(4));
    const oLng = Number(input.originLng.toFixed(4));
    const dLat = Number(input.destLat.toFixed(4));
    const dLng = Number(input.destLng.toFixed(4));
    const cacheKey = `rt:${oLat},${oLng}->${dLat},${dLng}:${travelMode}`;
    const cached = this.readCache<any>(cacheKey);
    if (cached) return { ...cached, cached: true };

    const data = await this.fetchWithQuota('routes', 'https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline',
      },
      body: JSON.stringify({
        origin: { location: { latLng: { latitude: input.originLat, longitude: input.originLng } } },
        destination: { location: { latLng: { latitude: input.destLat, longitude: input.destLng } } },
        travelMode,
      }),
    });

    const route = Array.isArray(data?.routes) ? data.routes[0] : null;
    if (!route) {
      return {
        found: false,
        distanceMeters: null,
        durationSeconds: null,
        durationText: null,
        encodedPolyline: null,
        points: [],
        externalDirectionsUrl,
        provider: 'google_routes_v2',
        isDemo: this.getMode() === 'demo',
        cached: false,
      };
    }

    const distanceMeters = Number(route.distanceMeters || 0);
    const durationSeconds = parseInt(String(route.duration || '0').replace(/\D/g, ''), 10) || 0;
    const mins = Math.max(1, Math.round(durationSeconds / 60));
    const durationText = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins} min`;
    const encodedPolyline = String(route.polyline?.encodedPolyline || '');

    const result = {
      found: true,
      distanceMeters,
      distanceText: distanceMeters >= 1000 ? `${(distanceMeters / 1000).toFixed(1)} km` : `${distanceMeters} m`,
      durationSeconds,
      durationText,
      encodedPolyline,
      points: decodePolyline(encodedPolyline),
      travelMode,
      externalDirectionsUrl,
      provider: 'google_routes_v2',
      isDemo: this.getMode() === 'demo',
    };
    this.writeCache(cacheKey, 'routes', result);
    return { ...result, cached: false };
  }
}
