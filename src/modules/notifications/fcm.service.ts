/**
 * CoBuddy Customer Backend — Zero-Dependency Google FCM HTTP v1 Push Sender
 *
 * Uses Node's built-in crypto (RS256 service-account JWT) + fetch against
 * https://fcm.googleapis.com/v1/projects/{projectId}/messages:send.
 *
 * Required env vars (same names as Companion backend):
 *   FIREBASE_PROJECT_ID
 *   FIREBASE_CLIENT_EMAIL
 *   FIREBASE_PRIVATE_KEY
 *
 * When unconfigured, returns false honestly and never claims delivery.
 */

import * as crypto from 'crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

export type CustomerNotificationChannel =
  | 'cobuddy_bookings'
  | 'cobuddy_chat'
  | 'cobuddy_sessions'
  | 'cobuddy_safety'
  | 'cobuddy_payments'
  | 'cobuddy_kyc'
  | 'cobuddy_notifications';

export interface CustomerPushPayload {
  title: string;
  body: string;
  category?: string;
  channelId?: CustomerNotificationChannel;
  route?: string;
  stack?: string;
  routeParams?: Record<string, unknown>;
  data?: Record<string, unknown>;
}

export function resolveCustomerChannelId(category?: string): CustomerNotificationChannel {
  const key = String(category || '').trim().toLowerCase();
  if (key.includes('request') || key.includes('booking')) return 'cobuddy_bookings';
  if (key.includes('chat') || key.includes('message')) return 'cobuddy_chat';
  if (key.includes('session')) return 'cobuddy_sessions';
  if (key.includes('safety') || key.includes('sos') || key.includes('alert')) return 'cobuddy_safety';
  if (key.includes('payment') || key.includes('refund') || key.includes('wallet')) return 'cobuddy_payments';
  if (key.includes('kyc') || key.includes('verif')) return 'cobuddy_kyc';
  return 'cobuddy_notifications';
}

export function stringifyCustomerFcmData(data?: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!data || typeof data !== 'object') return out;
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
  return out;
}

function base64Url(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

@Injectable()
export class FcmService {
  private readonly logger = new Logger(FcmService.name);
  private cachedAccessToken: { token: string; expiresAtMs: number } | null = null;
  private readonly projectId: string;
  private readonly clientEmail: string;
  private readonly privateKey: string;
  private readonly configured: boolean;

  constructor(@Optional() private readonly prisma?: PrismaService) {
    this.projectId = String(process.env.FIREBASE_PROJECT_ID || '').trim();
    this.clientEmail = String(process.env.FIREBASE_CLIENT_EMAIL || '').trim();
    this.privateKey = String(process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
    this.configured = Boolean(this.projectId && this.clientEmail && this.privateKey);
    if (!this.configured) {
      this.logger.warn(
        'FCM HTTP v1 not configured — Customer push notifications disabled. ' +
          'Set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY to enable.',
      );
    } else {
      this.logger.log('FCM HTTP v1 configured for Customer push notifications ✓');
    }
  }

  isConfigured(): boolean {
    return this.configured;
  }

  private async getAccessToken(): Promise<string | null> {
    if (!this.configured) return null;
    const now = Date.now();
    if (this.cachedAccessToken && this.cachedAccessToken.expiresAtMs - 60_000 > now) {
      return this.cachedAccessToken.token;
    }

    const iat = Math.floor(now / 1000);
    const exp = iat + 3600;
    const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64Url(
      JSON.stringify({
        iss: this.clientEmail,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: 'https://oauth2.googleapis.com/token',
        iat,
        exp,
      }),
    );
    const unsignedJwt = `${header}.${claims}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsignedJwt);
    signer.end();
    const signature = base64Url(signer.sign(this.privateKey));
    const assertion = `${unsignedJwt}.${signature}`;

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      this.logger.warn(`FCM OAuth2 token exchange failed with HTTP ${res.status}.`);
      return null;
    }
    const json = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) return null;
    this.cachedAccessToken = {
      token: json.access_token,
      expiresAtMs: now + (Number(json.expires_in) || 3600) * 1000,
    };
    return json.access_token;
  }

  private isCategoryAllowed(settings: any, category?: string): boolean {
    if (!settings) return true;
    if (settings.notificationsEnabled === false) return false;
    const key = String(category || '').toLowerCase();
    if (key.includes('chat') || key.includes('message')) {
      return settings.chatNotifications !== false;
    }
    if (key.includes('safety') || key.includes('sos')) {
      return settings.safetyNotifications !== false;
    }
    if (key.includes('booking') || key.includes('request') || key.includes('session')) {
      return settings.bookingNotifications !== false;
    }
    return true;
  }

  async sendToToken(token: string, payload: CustomerPushPayload): Promise<boolean> {
    if (!token || !this.configured) return false;
    const accessToken = await this.getAccessToken().catch(() => null);
    if (!accessToken) return false;

    const channelId = payload.channelId ?? resolveCustomerChannelId(payload.category);
    const data = stringifyCustomerFcmData({
      ...(payload.data || {}),
      category: payload.category || 'system',
      channelId,
      route: payload.route,
      stack: payload.stack,
      params: payload.routeParams,
    });

    try {
      const res = await fetch(
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/messages:send`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            message: {
              token,
              notification: {
                title: payload.title,
                body: payload.body,
              },
              data,
              android: {
                priority: 'HIGH',
                notification: {
                  channel_id: channelId,
                  sound: 'default',
                  default_sound: true,
                  default_vibrate_timings: true,
                  visibility: 'PUBLIC',
                  color: '#D4AF37',
                  notification_priority: 'PRIORITY_HIGH',
                },
              },
              apns: {
                headers: { 'apns-priority': '10' },
                payload: {
                  aps: { sound: 'default', badge: 1, 'content-available': 1 },
                },
              },
            },
          }),
          signal: AbortSignal.timeout(8000),
        },
      );
      if (res.ok) return true;
      const errText = await res.text().catch(() => '');
      if (
        (res.status === 404 || res.status === 400) &&
        (errText.includes('UNREGISTERED') || errText.includes('INVALID_ARGUMENT'))
      ) {
        this.logger.debug('Customer FCM token is stale/unregistered.');
        return false;
      }
      this.logger.warn(`Customer FCM push failed with HTTP ${res.status}.`);
      return false;
    } catch {
      this.logger.warn('Customer FCM push request timed out or failed.');
      return false;
    }
  }

  async sendToCustomer(customerId: string, payload: CustomerPushPayload): Promise<boolean> {
    if (!customerId || !this.configured || !this.prisma?.customer?.findUnique) return false;
    try {
      const customer = await this.prisma.customer.findUnique({
        where: { id: customerId },
        select: { fcmToken: true, settings: true },
      });
      if (!customer?.fcmToken) return false;
      if (!this.isCategoryAllowed(customer.settings, payload.category)) return false;

      const sent = await this.sendToToken(customer.fcmToken, payload);
      return sent;
    } catch {
      return false;
    }
  }
}
