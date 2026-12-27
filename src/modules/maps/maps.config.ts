export type MapsApiBucket = 'places' | 'geocode' | 'routes';
export type MapsMode = 'demo' | 'production' | 'disabled';

export const MAPS_DEFAULT_DEMO_DAILY_LIMIT = 80;
export const MAPS_HARD_DEMO_MAX_DAILY_LIMIT = 95;
export const MAPS_DEFAULT_PROD_DAILY_LIMIT = 5_000;
export const MAPS_MAX_CACHE_ENTRIES = 300;
export const MAPS_REQUEST_TIMEOUT_MS = 8_000;
export const MAPS_MAX_MATRIX_ELEMENTS = 25;
export const MAPS_QUOTA_TTL_SECONDS = 90_000;

/**
 * Retention/TTL limits enforced for Google Maps Platform responses.
 * Place IDs may be stored per Google Maps terms; routes/addresses/coords expire promptly.
 */
export const MAPS_CACHE_TTL_MS: Record<MapsApiBucket, number> = {
  places: 10 * 60 * 1000, // 10 min
  geocode: 24 * 60 * 60 * 1000, // 24 h (well below 30-day cap)
  routes: 5 * 60 * 1000, // 5 min
};

export const MAPS_FIELD_MASKS = {
  placesAutocomplete:
    'suggestions.placePrediction.placeId,suggestions.placePrediction.text.text,suggestions.placePrediction.structuredFormat.mainText.text,suggestions.placePrediction.structuredFormat.secondaryText.text',
  placesSearchText: 'places.id,places.displayName,places.formattedAddress,places.location',
  placeDetails: 'id,displayName,formattedAddress,location,addressComponents,types',
  geocodeAddress: 'results.formattedAddress,results.location,results.placeId',
  geocodeReverse: 'results.formattedAddress,results.placeId,results.addressComponents',
  computeRoutes: 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline',
  computeRouteMatrix: 'originIndex,destinationIndex,distanceMeters,duration,status,condition',
} as const;

export function getGoogleMapsApiKey(): string {
  return (process.env.GOOGLE_MAPS_SERVER_API_KEY || '').trim();
}

export function isMapsKillSwitchEnabled(): boolean {
  const flag = (process.env.GOOGLE_MAPS_ENABLED || '').trim().toLowerCase();
  const mode = (process.env.GOOGLE_MAPS_MODE || '').trim().toLowerCase();
  return flag === 'false' || flag === '0' || mode === 'disabled';
}

export function resolveGoogleMapsMode(): MapsMode {
  if (isMapsKillSwitchEnabled()) return 'disabled';
  const raw = (process.env.GOOGLE_MAPS_MODE || '').trim().toLowerCase();
  const isProd = process.env.NODE_ENV === 'production';
  const hasKey = Boolean(getGoogleMapsApiKey());
  if (!hasKey) return 'disabled';
  if (raw === 'demo') return isProd ? 'disabled' : 'demo';
  if (raw === 'production') return isProd ? 'production' : 'demo';
  // Fail closed in production unless explicitly enabled with production mode + billing key.
  return isProd ? 'disabled' : 'demo';
}

export function resolveGoogleMapsDailyLimit(mode: MapsMode): number {
  if (mode === 'production') {
    const parsed = Number(process.env.GOOGLE_MAPS_PROD_DAILY_LIMIT || MAPS_DEFAULT_PROD_DAILY_LIMIT);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : MAPS_DEFAULT_PROD_DAILY_LIMIT;
  }
  const parsed = Number(process.env.GOOGLE_MAPS_DEMO_DAILY_LIMIT || MAPS_DEFAULT_DEMO_DAILY_LIMIT);
  const safe = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : MAPS_DEFAULT_DEMO_DAILY_LIMIT;
  return mode === 'demo' ? Math.min(safe, MAPS_HARD_DEMO_MAX_DAILY_LIMIT) : safe;
}
