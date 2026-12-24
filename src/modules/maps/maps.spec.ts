import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import { MapsService, decodePolyline } from './maps.service';

describe('MapsService (demo quota guard, caching, Geocoding v4, Routes v2 & prod isolation)', () => {
  const originalEnv = process.env;
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  afterAll(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
  });

  it('decodes Google encoded polylines accurately', () => {
    const pts = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
    expect(pts.length).toBe(3);
    expect(pts[0]).toEqual({ latitude: 38.5, longitude: -120.2 });
    expect(pts[1]).toEqual({ latitude: 40.7, longitude: -120.95 });
    expect(pts[2]).toEqual({ latitude: 43.252, longitude: -126.453 });
  });

  it('blocks demo credentials in production mode (fails closed)', async () => {
    process.env.NODE_ENV = 'production';
    process.env.GOOGLE_MAPS_MODE = 'demo';
    process.env.GOOGLE_MAPS_SERVER_API_KEY = 'synthetic-demo-key';
    const svc = new MapsService();
    const status = await svc.getStatus();
    expect(status.configured).toBe(false);
    expect(status.mode).toBe('disabled');
    await expect(svc.searchPlaces({ query: 'Connaught Place' })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('uses Geocoding v4 (never legacy v3), caches repeated calls, and hard-stops at daily limit', async () => {
    process.env.NODE_ENV = 'development';
    process.env.GOOGLE_MAPS_MODE = 'demo';
    process.env.GOOGLE_MAPS_SERVER_API_KEY = 'synthetic-demo-key';
    process.env.GOOGLE_MAPS_DEMO_DAILY_LIMIT = '2';

    const fetchMock = jest.fn().mockImplementation(async (url: string) => {
      expect(url).toContain('geocode.googleapis.com/v4/');
      expect(url).not.toContain('/maps/api/geocode/json');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            {
              formattedAddress: 'Connaught Place, New Delhi',
              placeId: 'pl_cp',
              location: { latitude: 28.6315, longitude: 77.2167 },
            },
          ],
        }),
      };
    });
    global.fetch = fetchMock as any;

    const svc = new MapsService();
    const first = await svc.geocodeAddress('Connaught Place, New Delhi');
    expect(first).toMatchObject({ found: true, cached: false, latitude: 28.6315, longitude: 77.2167 });
    // Second identical call hits cache — zero extra quota consumed
    const second = await svc.geocodeAddress('Connaught Place, New Delhi');
    expect(second.cached).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Distinct call consumes quota #2
    await svc.geocodeAddress('India Gate, New Delhi');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Quota #3 is hard-stopped with HTTP 429 quotaExhausted=true (no upstream call)
    await expect(svc.geocodeAddress('Saket, New Delhi')).rejects.toMatchObject({
      status: 429,
      response: expect.objectContaining({ quotaExhausted: true, fallback: 'external_maps_url' }),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('computes routes via Routes API v2 and caches by rounded coordinates', async () => {
    process.env.NODE_ENV = 'test';
    process.env.GOOGLE_MAPS_MODE = 'demo';
    process.env.GOOGLE_MAPS_SERVER_API_KEY = 'synthetic-demo-key';
    process.env.GOOGLE_MAPS_DEMO_DAILY_LIMIT = '10';

    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        routes: [
          {
            distanceMeters: 4605,
            duration: '780s',
            polyline: { encodedPolyline: '_p~iF~ps|U_ulLnnqC' },
          },
        ],
      }),
    });
    global.fetch = fetchMock as any;

    const svc = new MapsService();
    const r = await svc.computeRoute({
      originLat: 28.6315,
      originLng: 77.2167,
      destLat: 28.6129,
      destLng: 77.2295,
      travelMode: 'DRIVE',
    });
    expect(r).toMatchObject({
      found: true,
      distanceMeters: 4605,
      distanceText: '4.6 km',
      durationSeconds: 780,
      durationText: '13 min',
      cached: false,
    });
    expect(r.points.length).toBe(2);
    expect(r.externalDirectionsUrl).toContain('google.com/maps/dir');
    const cached = await svc.computeRoute({
      originLat: 28.63151,
      originLng: 77.21671,
      destLat: 28.6129,
      destLng: 77.2295,
      travelMode: 'DRIVE',
    });
    expect(cached.cached).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns clear quotaExhausted fallback when upstream returns 429', async () => {
    process.env.NODE_ENV = 'test';
    process.env.GOOGLE_MAPS_MODE = 'demo';
    process.env.GOOGLE_MAPS_SERVER_API_KEY = 'synthetic-demo-key';
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 429, json: async () => ({}) }) as any;
    const svc = new MapsService();
    try {
      await svc.autocompletePlaces({ query: 'Hauz Khas' });
      fail('Expected 429 HttpException');
    } catch (e: any) {
      expect(e).toBeInstanceOf(HttpException);
      expect(e.getStatus()).toBe(429);
      expect(e.getResponse()).toMatchObject({ quotaExhausted: true, fallback: 'external_maps_url' });
    }
  });
});
