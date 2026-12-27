import { Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { RedisService } from '../../common/redis/redis.service';
import {
  getGoogleMapsApiKey,
  resolveGoogleMapsDailyLimit,
  resolveGoogleMapsMode,
} from './maps.config';
import { MapsCacheService } from './maps-cache.service';
import { GoogleGeocodingAdapter } from './adapters/google-geocoding.adapter';
import { GooglePlacesAdapter } from './adapters/google-places.adapter';
import { GoogleRoutesAdapter } from './adapters/google-routes.adapter';

export { decodePolyline, isValidLatLng, buildExternalDirectionsUrl, calculateHaversineKm } from './geo.util';
export type { RoutePoint } from './geo.util';
export type { MapsApiBucket } from './maps.config';

@Injectable()
export class MapsService {
  private readonly cache: MapsCacheService;
  private readonly geocoding: GoogleGeocodingAdapter;
  private readonly places: GooglePlacesAdapter;
  private readonly routes: GoogleRoutesAdapter;

  constructor(
    @Optional() private readonly redisService?: RedisService,
    @Optional() cache?: MapsCacheService,
    @Optional() geocoding?: GoogleGeocodingAdapter,
    @Optional() places?: GooglePlacesAdapter,
    @Optional() routes?: GoogleRoutesAdapter,
  ) {
    this.cache = cache ?? new MapsCacheService(redisService);
    this.geocoding = geocoding ?? new GoogleGeocodingAdapter(this.cache);
    this.places = places ?? new GooglePlacesAdapter(this.cache);
    this.routes = routes ?? new GoogleRoutesAdapter(this.cache);
  }

  getMode() {
    return resolveGoogleMapsMode();
  }

  getDailyLimit(): number {
    return resolveGoogleMapsDailyLimit(this.getMode());
  }

  private ensureAvailable(): string {
    const mode = this.getMode();
    const key = getGoogleMapsApiKey();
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
      this.cache.getQuotaUsed('places'),
      this.cache.getQuotaUsed('geocode'),
      this.cache.getQuotaUsed('routes'),
    ]);
    return {
      mode,
      configured: mode !== 'disabled',
      isDemo: mode === 'demo',
      nativeAndroidSdkSupported: mode === 'production',
      supportedApis: ['maps_js', 'places_new', 'geocoding_v4', 'routes_v2', 'route_matrix_v2'],
      dailyLimit: limit,
      quota: {
        places: { used: placesUsed, remaining: Math.max(0, limit - placesUsed) },
        geocode: { used: geocodeUsed, remaining: Math.max(0, limit - geocodeUsed) },
        routes: { used: routesUsed, remaining: Math.max(0, limit - routesUsed) },
      },
      fallback: 'external_maps_url',
    };
  }

  async autocompletePlaces(input: {
    query: string;
    lat?: number;
    lng?: number;
    radiusMeters?: number;
    sessionToken?: string;
  }) {
    const key = this.ensureAvailable();
    return this.places.autocomplete(key, input);
  }

  async searchPlaces(input: { query: string; lat?: number; lng?: number; maxResults?: number }) {
    const key = this.ensureAvailable();
    return this.places.searchText(key, input);
  }

  async getPlaceDetails(input: { placeId: string; sessionToken?: string }) {
    const key = this.ensureAvailable();
    return this.places.getPlaceDetails(key, input);
  }

  async geocodeAddress(address: string) {
    const key = this.ensureAvailable();
    return this.geocoding.geocodeAddress(key, address);
  }

  async reverseGeocode(lat: number, lng: number) {
    const key = this.ensureAvailable();
    return this.geocoding.reverseGeocode(key, lat, lng);
  }

  computeRoute(input: {
    originLat: number;
    originLng: number;
    destLat: number;
    destLng: number;
    travelMode?: 'DRIVE' | 'WALK' | 'TRANSIT';
  }) {
    const key = this.getMode() === 'disabled' ? null : getGoogleMapsApiKey() || null;
    return this.routes.computeRoute(key, input);
  }

  computeRouteMatrix(input: {
    origins: Array<{ latitude: number; longitude: number }>;
    destinations: Array<{ latitude: number; longitude: number }>;
    travelMode?: 'DRIVE' | 'WALK' | 'TRANSIT';
  }) {
    const key = this.getMode() === 'disabled' ? null : getGoogleMapsApiKey() || null;
    return this.routes.computeRouteMatrix(key, input);
  }
}
