import { BadRequestException, HttpException, HttpStatus, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { MAPS_FIELD_MASKS, MAPS_REQUEST_TIMEOUT_MS, resolveGoogleMapsMode } from '../maps.config';
import { MapsCacheService } from '../maps-cache.service';
import { isValidLatLng } from '../geo.util';

@Injectable()
export class GooglePlacesAdapter {
  private readonly logger = new Logger(GooglePlacesAdapter.name);

  constructor(private readonly cache: MapsCacheService) {}

  private async postJson(url: string, apiKey: string, fieldMask: string, body: Record<string, unknown>): Promise<any> {
    await this.cache.consumeQuota('places');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MAPS_REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': fieldMask,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        this.logger.warn(`Google Places API returned HTTP ${res.status}`);
        if (res.status === 429) {
          throw new HttpException(
            { message: 'Google Maps places upstream quota reached.', quotaExhausted: true, api: 'places', fallback: 'external_maps_url' },
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        throw new ServiceUnavailableException({
          message: `Google Maps places request failed (HTTP ${res.status}).`,
          fallback: 'external_maps_url',
        });
      }
      return data;
    } catch (err: any) {
      if (err instanceof HttpException) throw err;
      this.logger.warn('Google Places API request timed out or failed.');
      throw new ServiceUnavailableException({
        message: 'Google Maps places unavailable. Using fallback mode.',
        fallback: 'external_maps_url',
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async getJson(url: string, apiKey: string, fieldMask: string): Promise<any> {
    await this.cache.consumeQuota('places');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MAPS_REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': fieldMask,
        },
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        this.logger.warn(`Google Place Details returned HTTP ${res.status}`);
        if (res.status === 429) {
          throw new HttpException(
            { message: 'Google Maps places upstream quota reached.', quotaExhausted: true, api: 'places', fallback: 'external_maps_url' },
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        throw new ServiceUnavailableException({
          message: `Google Maps place details failed (HTTP ${res.status}).`,
          fallback: 'external_maps_url',
        });
      }
      return data;
    } catch (err: any) {
      if (err instanceof HttpException) throw err;
      this.logger.warn('Google Place Details request timed out or failed.');
      throw new ServiceUnavailableException({
        message: 'Google Maps place details unavailable.',
        fallback: 'external_maps_url',
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async autocomplete(
    apiKey: string,
    input: { query: string; lat?: number; lng?: number; radiusMeters?: number; sessionToken?: string },
  ) {
    const query = String(input?.query || '').trim();
    if (query.length < 2 || query.length > 160) {
      throw new BadRequestException('Search query must be between 2 and 160 characters.');
    }
    const bias = isValidLatLng(input.lat, input.lng)
      ? `${Number(input.lat).toFixed(2)},${Number(input.lng).toFixed(2)}`
      : 'none';
    const sessionToken = typeof input.sessionToken === 'string' && input.sessionToken.trim()
      ? input.sessionToken.trim().slice(0, 128)
      : undefined;
    // Skip cross-user caching when a sessionToken is supplied so billing session isolation is preserved.
    const cacheKey = sessionToken ? null : `ac:${query.toLowerCase()}:${bias}`;
    if (cacheKey) {
      const cached = await this.cache.read<any>(cacheKey);
      if (cached) return { ...cached, cached: true };
    }

    const body: Record<string, unknown> = { input: query, regionCode: 'IN' };
    if (sessionToken) body.sessionToken = sessionToken;
    if (isValidLatLng(input.lat, input.lng)) {
      body.locationBias = {
        circle: {
          center: { latitude: input.lat, longitude: input.lng },
          radius: Math.min(Math.max(Number(input.radiusMeters) || 15_000, 500), 50_000),
        },
      };
    }

    const data = await this.postJson(
      'https://places.googleapis.com/v1/places:autocomplete',
      apiKey,
      MAPS_FIELD_MASKS.placesAutocomplete,
      body,
    );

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

    const result = { suggestions, provider: 'google_places_new', isDemo: resolveGoogleMapsMode() === 'demo' };
    if (cacheKey) await this.cache.write(cacheKey, 'places', result);
    return { ...result, cached: false };
  }

  async searchText(
    apiKey: string,
    input: { query: string; lat?: number; lng?: number; maxResults?: number },
  ) {
    const query = String(input?.query || '').trim();
    if (query.length < 2 || query.length > 160) {
      throw new BadRequestException('Search query must be between 2 and 160 characters.');
    }
    const maxResultCount = Math.min(Math.max(Number(input.maxResults) || 6, 1), 10);
    const bias = isValidLatLng(input.lat, input.lng)
      ? `${Number(input.lat).toFixed(2)},${Number(input.lng).toFixed(2)}`
      : 'none';
    const cacheKey = `st:${query.toLowerCase()}:${bias}:${maxResultCount}`;
    const cached = await this.cache.read<any>(cacheKey);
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

    const data = await this.postJson(
      'https://places.googleapis.com/v1/places:searchText',
      apiKey,
      MAPS_FIELD_MASKS.placesSearchText,
      body,
    );

    const places = Array.isArray(data?.places)
      ? data.places
          .map((p: any) => ({
            placeId: String(p.id || ''),
            name: String(p.displayName?.text || ''),
            address: String(p.formattedAddress || ''),
            latitude: Number(p.location?.latitude),
            longitude: Number(p.location?.longitude),
          }))
          .filter((p: any) => isValidLatLng(p.latitude, p.longitude))
      : [];

    const result = { places, provider: 'google_places_new', isDemo: resolveGoogleMapsMode() === 'demo' };
    await this.cache.write(cacheKey, 'places', result);
    return { ...result, cached: false };
  }

  async getPlaceDetails(apiKey: string, input: { placeId: string; sessionToken?: string }) {
    const placeId = String(input?.placeId || '').trim();
    if (!placeId || placeId.length > 256 || /[^a-zA-Z0-9_\-]/.test(placeId)) {
      throw new BadRequestException('Invalid placeId.');
    }
    const sessionToken = typeof input.sessionToken === 'string' && input.sessionToken.trim()
      ? input.sessionToken.trim().slice(0, 128)
      : undefined;
    const url = sessionToken
      ? `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?sessionToken=${encodeURIComponent(sessionToken)}`
      : `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`;

    const data = await this.getJson(url, apiKey, MAPS_FIELD_MASKS.placeDetails);
    const components: any[] = Array.isArray(data?.addressComponents) ? data.addressComponents : [];
    const pick = (type: string) =>
      components.find((c) => Array.isArray(c?.types) && c.types.includes(type))?.longText || null;
    const lat = Number(data?.location?.latitude);
    const lng = Number(data?.location?.longitude);
    if (!isValidLatLng(lat, lng)) {
      return { found: false, placeId, provider: 'google_places_new', isDemo: resolveGoogleMapsMode() === 'demo' };
    }
    return {
      found: true,
      placeId: String(data?.id || placeId),
      name: String(data?.displayName?.text || ''),
      address: String(data?.formattedAddress || ''),
      city: pick('locality') || pick('administrative_area_level_2'),
      area: pick('sublocality_level_1') || pick('sublocality') || pick('neighborhood'),
      state: pick('administrative_area_level_1'),
      types: Array.isArray(data?.types) ? data.types.slice(0, 10) : [],
      latitude: lat,
      longitude: lng,
      provider: 'google_places_new',
      isDemo: resolveGoogleMapsMode() === 'demo',
    };
  }
}
