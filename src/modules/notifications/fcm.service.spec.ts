import {
  FcmService,
  resolveCustomerChannelId,
  stringifyCustomerFcmData,
} from './fcm.service';

describe('Customer FcmService', () => {
  const prevEnv = {
    id: process.env.FIREBASE_PROJECT_ID,
    email: process.env.FIREBASE_CLIENT_EMAIL,
    key: process.env.FIREBASE_PRIVATE_KEY,
  };

  afterEach(() => {
    process.env.FIREBASE_PROJECT_ID = prevEnv.id;
    process.env.FIREBASE_CLIENT_EMAIL = prevEnv.email;
    process.env.FIREBASE_PRIVATE_KEY = prevEnv.key;
  });

  it('returns false honestly when Firebase credentials are not configured', async () => {
    delete process.env.FIREBASE_PROJECT_ID;
    delete process.env.FIREBASE_CLIENT_EMAIL;
    delete process.env.FIREBASE_PRIVATE_KEY;

    const service = new FcmService();
    expect(service.isConfigured()).toBe(false);
    await expect(
      service.sendToToken('tok_123', { title: 'Booking Confirmed', body: 'Ready!' }),
    ).resolves.toBe(false);
  });

  it('maps notification categories to high-importance Android channels', () => {
    expect(resolveCustomerChannelId('booking')).toBe('cobuddy_bookings');
    expect(resolveCustomerChannelId('chat')).toBe('cobuddy_chat');
    expect(resolveCustomerChannelId('session')).toBe('cobuddy_sessions');
    expect(resolveCustomerChannelId('safety')).toBe('cobuddy_safety');
    expect(resolveCustomerChannelId('payment')).toBe('cobuddy_payments');
    expect(resolveCustomerChannelId('kyc')).toBe('cobuddy_kyc');
    expect(resolveCustomerChannelId('other')).toBe('cobuddy_notifications');
  });

  it('stringifies FCM data values and strips nullish keys', () => {
    expect(
      stringifyCustomerFcmData({
        route: 'BookingDetailScreen',
        params: { bookingId: 'b_1' },
        count: 2,
        skip: undefined,
      }),
    ).toEqual({
      route: 'BookingDetailScreen',
      params: '{"bookingId":"b_1"}',
      count: '2',
    });
  });

  it('respects disabled customer notification preferences', async () => {
    const findUnique = jest.fn().mockResolvedValue({
      fcmToken: 'tok_abc',
      settings: { notificationsEnabled: false },
    });
    const service = new FcmService({ customer: { findUnique } } as any);
    (service as any).configured = true;
    const sendSpy = jest.spyOn(service, 'sendToToken').mockResolvedValue(true);

    await expect(
      service.sendToCustomer('cus_1', {
        title: 'New message',
        body: 'Hi',
        category: 'chat',
      }),
    ).resolves.toBe(false);
    expect(sendSpy).not.toHaveBeenCalled();
  });
});
