import { BadRequestException, HttpException, HttpStatus, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { MAPS_FIELD_MASKS, MAPS_REQUEST_TIMEOUT_MS, MapsApiBucket, resolveGoogleMapsMode } from '../maps.config';
import { MapsCacheService } from '../maps-cache.service';
import { isValidLatLng } from '../geo.util';

@Injectable()
export class GoogleGeocodingAdapter {
  private readonly logger = new Logger(GoogleGeocodingAdapter.name);

  constructor(private readonly cache: MapsCacheService) {}

  private async fetchWithQuota(api: MapsApiBucket, url: string, init: RequestInit): Promise<any> {
    await this.cache.consumeQuota(api);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MAPS_REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        this.logger.warn(`Google Maps ${api} returned HTTP ${res.status}`);
        if (res.status === 429) {
          throw new HttpException(
            { message: `Google Maps ${api} upstream quota reached.`, quotaExhausted: true, api, fallback: 'external_maps_url' },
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

  async geocodeAddress(apiKey: string, address: string) {
    const cleaned = String(address || '').trim();
    if (cleaned.length < 3 || cleaned.length > 200) {
      throw new BadRequestException('Address must be between 3 and 200 characters.');
    }
    const cacheKey = `gf:${cleaned.toLowerCase()}`;
    const cached = await this.cache.read<any>(cacheKey);
    if (cached) return { ...cached, cached: true };

    // Use X-Goog-Api-Key header — never pass API key in URL query string.
    const url = `https://geocode.googleapis.com/v4/geocode/address/${encodeURIComponent(cleaned)}`;
    const data = await this.fetchWithQuota('geocode', url, {
      method: 'GET',
      headers: {
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': MAPS_FIELD_MASKS.geocodeAddress,
      },
    });
    const first = Array.isArray(data?.results) ? data.results[0] : null;
    if (!first?.location || !isValidLatLng(first.location.latitude, first.location.longitude)) {
      return {
        found: false,
        provider: 'google_geocoding_v4',
        isDemo: resolveGoogleMapsMode() === 'demo',
        cached: false,
      };
    }
    const result = {
      found: true,
      placeId: String(first.placeId || ''),
      address: String(first.formattedAddress || cleaned),
      latitude: Number(first.location.latitude),
      longitude: Number(first.location.longitude),
      provider: 'google_geocoding_v4',
      isDemo: resolveGoogleMapsMode() === 'demo',
    };
    await this.cache.write(cacheKey, 'geocode', result);
    return { ...result, cached: false };
  }

  async reverseGeocode(apiKey: string, lat: number, lng: number) {
    if (!isValidLatLng(lat, lng)) {
      throw new BadRequestException('Invalid latitude or longitude.');
    }
    const rLat = Number(lat.toFixed(4));
    const rLng = Number(lng.toFixed(4));
    const cacheKey = `gr:${rLat},${rLng}`;
    const cached = await this.cache.read<any>(cacheKey);
    if (cached) return { ...cached, cached: true };

    const url = `https://geocode.googleapis.com/v4/geocode/location/${rLat},${rLng}`;
    const data = await this.fetchWithQuota('geocode', url, {
      method: 'GET',
      headers: {
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': MAPS_FIELD_MASKS.geocodeReverse,
      },
    });
    const first = Array.isArray(data?.results) ? data.results[0] : null;
    const components: any[] = Array.isArray(first?.addressComponents) ? first.addressComponents : [];
    const pick = (type: string) =>
      components.find((c) => Array.isArray(c?.types) && c.types.includes(type))?.longText || null;

    const result = {
      found: Boolean(first),
      placeId: first?.placeId ? String(first.placeId) : null,
      address: first?.formattedAddress ? String(first.formattedAddress) : `${rLat}, ${rLng}`,
      city: pick('locality') || pick('administrative_area_level_2'),
      area: pick('sublocality_level_1') || pick('sublocality') || pick('neighborhood'),
      state: pick('administrative_area_level_1'),
      provider: 'google_geocoding_v4',
      isDemo: resolveGoogleMapsMode() === 'demo',
    };
    await this.cache.write(cacheKey, 'geocode', result);
    return { ...result, cached: false };
  }
}
