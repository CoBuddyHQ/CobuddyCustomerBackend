import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import { MapsService, decodePolyline } from './maps.service';

describe('MapsService (Google Maps Platform adapters, Redis quota guard, security & honest fallbacks)', () => {
  const originalEnv = process.env;
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.GOOGLE_MAPS_ENABLED;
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

  it('blocks demo credentials in production mode and honors kill switch (fails closed)', async () => {
    process.env.NODE_ENV = 'production';
    process.env.GOOGLE_MAPS_MODE = 'demo';
    process.env.GOOGLE_MAPS_SERVER_API_KEY = 'synthetic-demo-key';
    const svc = new MapsService();
    expect(await svc.getStatus()).toMatchObject({ configured: false, mode: 'disabled' });
    await expect(svc.searchPlaces({ query: 'DB City Mall Bhopal' })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );

    process.env.NODE_ENV = 'test';
    process.env.GOOGLE_MAPS_ENABLED = 'false';
    expect(svc.getMode()).toBe('disabled');
  });

  it('uses Geocoding v4 with X-Goog-Api-Key header (never ?key= in URL), caches, and enforces daily quota via RedisService.incrWithTtl', async () => {
    process.env.NODE_ENV = 'development';
    process.env.GOOGLE_MAPS_MODE = 'demo';
    process.env.GOOGLE_MAPS_SERVER_API_KEY = 'synthetic-demo-key';
    process.env.GOOGLE_MAPS_DEMO_DAILY_LIMIT = '2';

    const store = new Map<string, string>();
    const fakeRedis: any = {
      get: jest.fn(async (k: string) => store.get(k) ?? null),
      setWithTtl: jest.fn(async (k: string, v: string) => {
        store.set(k, v);
      }),
      incrWithTtl: jest.fn(async (k: string) => {
        const next = Number(store.get(k) || '0') + 1;
        store.set(k, String(next));
        return next;
      }),
    };

    const fetchMock = jest.fn().mockImplementation(async (url: string, init: RequestInit) => {
      expect(url).toContain('geocode.googleapis.com/v4/');
      expect(url).not.toContain('key=');
      expect(url).not.toContain('/maps/api/geocode/json');
      const headers = init.headers as Record<string, string>;
      expect(headers['X-Goog-Api-Key']).toBe('synthetic-demo-key');
      expect(headers['X-Goog-FieldMask']).toBeTruthy();
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            {
              formattedAddress: 'DB City Mall, Arera Hills, Bhopal',
              placeId: 'pl_db_city',
              location: { latitude: 23.2332, longitude: 77.4343 },
            },
          ],
        }),
      };
    });
    global.fetch = fetchMock as any;

    const svc = new MapsService(fakeRedis);
    const first = await svc.geocodeAddress('DB City Mall, Bhopal');
    expect(first).toMatchObject({ found: true, cached: false, latitude: 23.2332, longitude: 77.4343 });
    expect(fakeRedis.incrWithTtl).toHaveBeenCalledTimes(1);

    const second = await svc.geocodeAddress('DB City Mall, Bhopal');
    expect(second.cached).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await svc.geocodeAddress('MP Nagar, Bhopal');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(svc.geocodeAddress('New Market, Bhopal')).rejects.toMatchObject({
      status: 429,
      response: expect.objectContaining({ quotaExhausted: true, fallback: 'external_maps_url' }),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sends X-Goog-FieldMask and sessionToken on Places (New) autocomplete and Place Details', async () => {
    process.env.NODE_ENV = 'test';
    process.env.GOOGLE_MAPS_MODE = 'demo';
    process.env.GOOGLE_MAPS_SERVER_API_KEY = 'synthetic-demo-key';
    process.env.GOOGLE_MAPS_DEMO_DAILY_LIMIT = '10';

    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          suggestions: [
            {
              placePrediction: {
                placeId: 'ChIJ_bhopal_1',
                text: { text: 'DB City Mall, Bhopal' },
                structuredFormat: {
                  mainText: { text: 'DB City Mall' },
                  secondaryText: { text: 'Arera Hills, Bhopal' },
                },
              },
            },
          ],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          id: 'ChIJ_bhopal_1',
          displayName: { text: 'DB City Mall' },
          formattedAddress: 'Arera Hills, Bhopal, MP',
          location: { latitude: 23.2332, longitude: 77.4343 },
          addressComponents: [{ types: ['locality'], longText: 'Bhopal' }],
        }),
      });
    global.fetch = fetchMock as any;

    const svc = new MapsService();
    const ac = await svc.autocompletePlaces({ query: 'DB City', sessionToken: 'sess_tok_1' });
    expect(ac.suggestions[0]).toMatchObject({ placeId: 'ChIJ_bhopal_1', title: 'DB City Mall' });
    const acInit = fetchMock.mock.calls[0][1];
    expect(acInit.headers['X-Goog-FieldMask']).toContain('suggestions.placePrediction.placeId');
    expect(JSON.parse(acInit.body).sessionToken).toBe('sess_tok_1');

    const details = await svc.getPlaceDetails({ placeId: 'ChIJ_bhopal_1', sessionToken: 'sess_tok_1' });
    expect(details).toMatchObject({ found: true, city: 'Bhopal', latitude: 23.2332, longitude: 77.4343 });
    expect(fetchMock.mock.calls[1][0]).toContain('sessionToken=sess_tok_1');
  });

  it('computes routes via Routes API v2 and falls back honestly to straight-line Haversine (no fabricated driving ETA) on failure or disabled key', async () => {
    process.env.NODE_ENV = 'test';
    process.env.GOOGLE_MAPS_MODE = 'disabled';
    delete process.env.GOOGLE_MAPS_SERVER_API_KEY;

    const disabledSvc = new MapsService();
    const fallback = await disabledSvc.computeRoute({
      originLat: 23.2599,
      originLng: 77.4126,
      destLat: 23.2332,
      destLng: 77.4343,
      travelMode: 'DRIVE',
    });
    expect(fallback).toMatchObject({
      found: false,
      fallbackUsed: true,
      distanceSource: 'haversine_straight_line',
      drivingEtaAvailable: false,
      durationSeconds: null,
      durationText: null,
    });
    expect(fallback.straightLineDistanceMeters).toBeGreaterThan(3000);
    expect(fallback.externalDirectionsUrl).toContain('google.com/maps/dir');

    const matrixFallback = await disabledSvc.computeRouteMatrix({
      origins: [{ latitude: 23.2599, longitude: 77.4126 }],
      destinations: [{ latitude: 23.2332, longitude: 77.4343 }],
      travelMode: 'DRIVE',
    });
    expect(matrixFallback.fallbackUsed).toBe(true);
    expect(matrixFallback.elements[0]).toMatchObject({
      distanceSource: 'haversine_straight_line',
      drivingEtaAvailable: false,
      durationSeconds: null,
    });

    // Live mocked Routes v2 call
    process.env.GOOGLE_MAPS_MODE = 'demo';
    process.env.GOOGLE_MAPS_SERVER_API_KEY = 'synthetic-demo-key';
    process.env.GOOGLE_MAPS_DEMO_DAILY_LIMIT = '10';
    global.fetch = jest.fn().mockResolvedValue({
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
    }) as any;
    const svc = new MapsService();
    const r = await svc.computeRoute({
      originLat: 23.2599,
      originLng: 77.4126,
      destLat: 23.2332,
      destLng: 77.4343,
      travelMode: 'DRIVE',
    });
    expect(r).toMatchObject({
      found: true,
      fallbackUsed: false,
      distanceSource: 'google_routes_v2',
      drivingEtaAvailable: true,
      distanceMeters: 4605,
      durationText: '13 min',
    });
  });

  it('returns clear quotaExhausted fallback when Places upstream returns 429', async () => {
    process.env.NODE_ENV = 'test';
    process.env.GOOGLE_MAPS_MODE = 'demo';
    process.env.GOOGLE_MAPS_SERVER_API_KEY = 'synthetic-demo-key';
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 429, json: async () => ({}) }) as any;
    const svc = new MapsService();
    try {
      await svc.autocompletePlaces({ query: 'Arera Colony' });
      fail('Expected 429 HttpException');
    } catch (e: any) {
      expect(e).toBeInstanceOf(HttpException);
      expect(e.getStatus()).toBe(429);
      expect(e.getResponse()).toMatchObject({ quotaExhausted: true, fallback: 'external_maps_url' });
    }
  });
});
