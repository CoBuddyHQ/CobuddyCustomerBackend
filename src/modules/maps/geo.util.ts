export interface RoutePoint {
  latitude: number;
  longitude: number;
}

export function isValidLatLng(lat: unknown, lng: unknown): lat is number {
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

export function calculateHaversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Number((R * c).toFixed(2));
}

export function formatDistanceText(distanceMeters: number): string {
  if (!Number.isFinite(distanceMeters) || distanceMeters < 0) return '';
  return distanceMeters >= 1000 ? `${(distanceMeters / 1000).toFixed(1)} km` : `${Math.round(distanceMeters)} m`;
}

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

/**
 * Honest straight-line fallback when Google Routes API is disabled, quota-exhausted, or unavailable.
 * Never fabricates driving distance or ETA.
 */
export function buildStraightLineRouteFallback(input: {
  originLat: number;
  originLng: number;
  destLat: number;
  destLng: number;
  travelMode: 'DRIVE' | 'WALK' | 'TRANSIT';
  externalDirectionsUrl: string;
  reason: string;
  quotaExhausted?: boolean;
}) {
  const straightLineKm = calculateHaversineKm(input.originLat, input.originLng, input.destLat, input.destLng);
  const straightLineMeters = Math.round(straightLineKm * 1000);
  return {
    found: false,
    fallbackUsed: true,
    distanceSource: 'haversine_straight_line' as const,
    drivingEtaAvailable: false,
    distanceMeters: null,
    distanceText: null,
    straightLineDistanceMeters: straightLineMeters,
    straightLineDistanceText: `~${formatDistanceText(straightLineMeters)} straight-line`,
    durationSeconds: null,
    durationText: null,
    encodedPolyline: null,
    points: [],
    travelMode: input.travelMode,
    externalDirectionsUrl: input.externalDirectionsUrl,
    provider: 'haversine_fallback',
    quotaExhausted: Boolean(input.quotaExhausted),
    reason: input.reason,
    isDemo: false,
    cached: false,
  };
}
