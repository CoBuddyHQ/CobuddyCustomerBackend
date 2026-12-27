import { BadRequestException, HttpException, Injectable, Logger } from '@nestjs/common';
import {
  MAPS_FIELD_MASKS,
  MAPS_MAX_MATRIX_ELEMENTS,
  MAPS_REQUEST_TIMEOUT_MS,
  resolveGoogleMapsMode,
} from '../maps.config';
import { MapsCacheService } from '../maps-cache.service';
import {
  buildExternalDirectionsUrl,
  buildStraightLineRouteFallback,
  calculateHaversineKm,
  decodePolyline,
  formatDistanceText,
  isValidLatLng,
} from '../geo.util';

@Injectable()
export class GoogleRoutesAdapter {
  private readonly logger = new Logger(GoogleRoutesAdapter.name);

  constructor(private readonly cache: MapsCacheService) {}

  private normalizeMode(raw?: string): { travelMode: 'DRIVE' | 'WALK' | 'TRANSIT'; urlMode: 'driving' | 'walking' | 'transit' } {
    const up = String(raw || 'DRIVE').toUpperCase();
    if (up === 'WALK') return { travelMode: 'WALK', urlMode: 'walking' };
    if (up === 'TRANSIT') return { travelMode: 'TRANSIT', urlMode: 'transit' };
    return { travelMode: 'DRIVE', urlMode: 'driving' };
  }

  async computeRoute(
    apiKey: string | null,
    input: {
      originLat: number;
      originLng: number;
      destLat: number;
      destLng: number;
      travelMode?: 'DRIVE' | 'WALK' | 'TRANSIT';
    },
  ) {
    if (!isValidLatLng(input?.originLat, input?.originLng) || !isValidLatLng(input?.destLat, input?.destLng)) {
      throw new BadRequestException('Valid origin and destination coordinates are required.');
    }
    const { travelMode, urlMode } = this.normalizeMode(input.travelMode);
    const externalDirectionsUrl = buildExternalDirectionsUrl(
      input.destLat,
      input.destLng,
      urlMode,
      input.originLat,
      input.originLng,
    );

    if (!apiKey || resolveGoogleMapsMode() === 'disabled') {
      return buildStraightLineRouteFallback({
        originLat: input.originLat,
        originLng: input.originLng,
        destLat: input.destLat,
        destLng: input.destLng,
        travelMode,
        externalDirectionsUrl,
        reason: 'google_maps_disabled',
      });
    }

    const oLat = Number(input.originLat.toFixed(4));
    const oLng = Number(input.originLng.toFixed(4));
    const dLat = Number(input.destLat.toFixed(4));
    const dLng = Number(input.destLng.toFixed(4));
    const cacheKey = `rt:${oLat},${oLng}->${dLat},${dLng}:${travelMode}`;
    const cached = await this.cache.read<any>(cacheKey);
    if (cached) return { ...cached, cached: true };

    try {
      await this.cache.consumeQuota('routes');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), MAPS_REQUEST_TIMEOUT_MS);
      let data: any;
      try {
        const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': apiKey,
            'X-Goog-FieldMask': MAPS_FIELD_MASKS.computeRoutes,
          },
          body: JSON.stringify({
            origin: { location: { latLng: { latitude: input.originLat, longitude: input.originLng } } },
            destination: { location: { latLng: { latitude: input.destLat, longitude: input.destLng } } },
            travelMode,
          }),
          signal: controller.signal,
        });
        data = await res.json().catch(() => ({}));
        if (!res.ok) {
          this.logger.warn(`Google Routes computeRoutes returned HTTP ${res.status}`);
          return buildStraightLineRouteFallback({
            originLat: input.originLat,
            originLng: input.originLng,
            destLat: input.destLat,
            destLng: input.destLng,
            travelMode,
            externalDirectionsUrl,
            reason: res.status === 429 ? 'upstream_quota_exhausted' : `upstream_http_${res.status}`,
            quotaExhausted: res.status === 429,
          });
        }
      } finally {
        clearTimeout(timer);
      }

      const route = Array.isArray(data?.routes) ? data.routes[0] : null;
      if (!route) {
        return buildStraightLineRouteFallback({
          originLat: input.originLat,
          originLng: input.originLng,
          destLat: input.destLat,
          destLng: input.destLng,
          travelMode,
          externalDirectionsUrl,
          reason: 'no_route_returned',
        });
      }

      const distanceMeters = Number(route.distanceMeters || 0);
      const durationSeconds = parseInt(String(route.duration || '0').replace(/\D/g, ''), 10) || 0;
      const mins = Math.max(1, Math.round(durationSeconds / 60));
      const durationText = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins} min`;
      const encodedPolyline = String(route.polyline?.encodedPolyline || '');

      const result = {
        found: true,
        fallbackUsed: false,
        distanceSource: 'google_routes_v2' as const,
        drivingEtaAvailable: true,
        distanceMeters,
        distanceText: formatDistanceText(distanceMeters),
        durationSeconds,
        durationText,
        encodedPolyline,
        points: decodePolyline(encodedPolyline),
        travelMode,
        externalDirectionsUrl,
        provider: 'google_routes_v2',
        isDemo: resolveGoogleMapsMode() === 'demo',
      };
      await this.cache.write(cacheKey, 'routes', result);
      return { ...result, cached: false };
    } catch (err: any) {
      const quotaExhausted = err instanceof HttpException && err.getStatus() === 429;
      return buildStraightLineRouteFallback({
        originLat: input.originLat,
        originLng: input.originLng,
        destLat: input.destLat,
        destLng: input.destLng,
        travelMode,
        externalDirectionsUrl,
        reason: quotaExhausted ? 'daily_quota_exhausted' : 'upstream_unavailable',
        quotaExhausted,
      });
    }
  }

  async computeRouteMatrix(
    apiKey: string | null,
    input: {
      origins: Array<{ latitude: number; longitude: number }>;
      destinations: Array<{ latitude: number; longitude: number }>;
      travelMode?: 'DRIVE' | 'WALK' | 'TRANSIT';
    },
  ) {
    const origins = Array.isArray(input?.origins) ? input.origins : [];
    const destinations = Array.isArray(input?.destinations) ? input.destinations : [];
    if (origins.length === 0 || destinations.length === 0) {
      throw new BadRequestException('At least one origin and destination are required.');
    }
    if (origins.length * destinations.length > MAPS_MAX_MATRIX_ELEMENTS) {
      throw new BadRequestException(`Route matrix exceeds max ${MAPS_MAX_MATRIX_ELEMENTS} origin×destination pairs.`);
    }
    for (const p of [...origins, ...destinations]) {
      if (!isValidLatLng(p?.latitude, p?.longitude)) {
        throw new BadRequestException('All matrix coordinates must be valid latitude/longitude pairs.');
      }
    }

    const { travelMode } = this.normalizeMode(input.travelMode);
    const buildFallbackMatrix = (reason: string, quotaExhausted = false) => {
      const elements: any[] = [];
      origins.forEach((o, originIndex) => {
        destinations.forEach((d, destinationIndex) => {
          const straightKm = calculateHaversineKm(o.latitude, o.longitude, d.latitude, d.longitude);
          elements.push({
            originIndex,
            destinationIndex,
            distanceSource: 'haversine_straight_line',
            drivingEtaAvailable: false,
            distanceMeters: null,
            straightLineDistanceMeters: Math.round(straightKm * 1000),
            durationSeconds: null,
          });
        });
      });
      return {
        fallbackUsed: true,
        provider: 'haversine_fallback',
        travelMode,
        quotaExhausted,
        reason,
        elements,
      };
    };

    if (!apiKey || resolveGoogleMapsMode() === 'disabled') {
      return buildFallbackMatrix('google_maps_disabled');
    }

    try {
      await this.cache.consumeQuota('routes');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), MAPS_REQUEST_TIMEOUT_MS);
      try {
        const res = await fetch('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': apiKey,
            'X-Goog-FieldMask': MAPS_FIELD_MASKS.computeRouteMatrix,
          },
          body: JSON.stringify({
            origins: origins.map((o) => ({ waypoint: { location: { latLng: o } } })),
            destinations: destinations.map((d) => ({ waypoint: { location: { latLng: d } } })),
            travelMode,
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          this.logger.warn(`Google Routes computeRouteMatrix returned HTTP ${res.status}`);
          return buildFallbackMatrix(
            res.status === 429 ? 'upstream_quota_exhausted' : `upstream_http_${res.status}`,
            res.status === 429,
          );
        }
        const rows = await res.json().catch(() => []);
        const elements = Array.isArray(rows)
          ? rows.map((row: any) => ({
              originIndex: Number(row.originIndex ?? 0),
              destinationIndex: Number(row.destinationIndex ?? 0),
              distanceSource: 'google_routes_v2_matrix',
              drivingEtaAvailable: row.condition === 'ROUTE_EXISTS' && Boolean(row.duration),
              distanceMeters: Number.isFinite(Number(row.distanceMeters)) ? Number(row.distanceMeters) : null,
              durationSeconds: row.duration ? parseInt(String(row.duration).replace(/\D/g, ''), 10) || 0 : null,
              condition: row.condition || null,
            }))
          : [];
        return {
          fallbackUsed: false,
          provider: 'google_routes_v2_matrix',
          travelMode,
          isDemo: resolveGoogleMapsMode() === 'demo',
          elements,
        };
      } finally {
        clearTimeout(timer);
      }
    } catch (err: any) {
      const quotaExhausted = err instanceof HttpException && err.getStatus() === 429;
      return buildFallbackMatrix(quotaExhausted ? 'daily_quota_exhausted' : 'upstream_unavailable', quotaExhausted);
    }
  }
}
