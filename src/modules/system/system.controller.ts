import { Controller, Get, Optional } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { ACTIVITY_CATEGORIES } from '../../common/constants/activity-catalog';
import { CompanionClientService } from '../companion-client/companion-client.service';

export const ADMIN_VALUES = {
  walletBalanceLimits: { nonKycMax: 10000 },
  commission: {
    minimumWithdrawalAmount: 1000,
    serviceFee: 50,
    platformFeePercentage: 15,
    taxPercentage: 18,
  },
  pricing: { cancellationFeePercentage: 10 },
  cancellationRefundTiers: {
    tier1: { minHours: 48, refundPercent: 100 },
    tier2: { minHours: 24, maxHours: 48, refundPercent: 50 },
    tier3: { maxHours: 24, refundPercent: 0 },
  },
  venue: {
    allowedPlaceTypes: ['cafe', 'restaurant', 'park', 'museum', 'book_store', 'shopping_mall', 'movie_theater', 'amusement_park'],
    excludedPlaceTypes: ['lodging', 'bar'],
  },
  reviewTags: {
    praise: ['great_listener', 'dressed_well', 'safe_comforting', 'punctual'],
    concern: ['catfished_fake_profile', 'boring', 'late', 'rude_unprofessional', 'made_uncomfortable'],
  },
  ticketCategories: [
    'payment_payout', 'booking_session', 'safety_incident', 'verification',
    'account_access', 'dispute', 'general', 'age_minor_escalation', 'marketing_promo', 'feedback'
  ],
  incidentTypes: [
    'harassment', 'safety_concern', 'no_show', 'payment_dispute', 'inappropriate_behavior',
    'emergency', 'unauthorized_recording', 'privacy_violation', 'scam', 'no_show_customer',
    'identity_mismatch', 'other'
  ],
  cancellationReasons: [
    'found_another_companion', 'booked_by_mistake', 'changed_mind',
    'personal_emergency', 'unresponsive'
  ],
  disputeReasons: [
    'payment_not_received', 'unfair_cancellation', 'false_review', 'no_show',
    'service_quality', 'different_profile', 'early_end', 'companion_late',
    'customer_late', 'safety_concern', 'other'
  ],
  kycDocTypes: ['AADHAAR', 'PAN', 'PASSPORT', 'DRIVING_LICENSE', 'VOTER_ID'],
  spokenLanguages: [
    'en', 'hi', 'mr', 'gu', 'bn', 'ta', 'te', 'kn', 'ml', 'pa', 'ur', 'or', 'hinglish', 'fr', 'es'
  ],
  genderOptions: ['Male', 'Female', 'Non-binary', 'Prefer not to say'],
  notificationCategories: [
    'request', 'session', 'safety', 'payout', 'support',
    'policy', 'training', 'system', 'wallet', 'promotion', 'reminder'
  ],
  activityCategories: ACTIVITY_CATEGORIES,
};

@ApiTags('System')
@Controller('system')
export class SystemController {
  constructor(@Optional() private readonly companionClient?: CompanionClientService) {}

  static buildLiveAdminValues(bundle: any) {
    if (!bundle) return ADMIN_VALUES;
    const sys = bundle.systemConfig || {};
    const defs = bundle.defaults || {};
    const placeTypes = Array.isArray(bundle.placeTypes) ? bundle.placeTypes : [];
    const allowedPlaceTypes =
      placeTypes.length > 0
        ? placeTypes
            .filter((p: any) => p.isAllowed !== false)
            .map((p: any) => String(p.typeName || p.code || '').toLowerCase())
            .filter(Boolean)
        : ADMIN_VALUES.venue.allowedPlaceTypes;

    const rawPolicy = bundle.bookingPolicy || {};
    const rawTiers = Array.isArray(rawPolicy.cancellationRefundTiers)
      ? rawPolicy.cancellationRefundTiers
      : [];

    return {
      ...ADMIN_VALUES,
      ...(rawTiers.length >= 3
        ? {
            cancellationRefundTiers: {
              tier1: {
                minHours: Number(rawTiers[0]?.noticeHoursMin ?? ADMIN_VALUES.cancellationRefundTiers.tier1.minHours),
                refundPercent: Number(rawTiers[0]?.refundPercent ?? ADMIN_VALUES.cancellationRefundTiers.tier1.refundPercent),
              },
              tier2: {
                minHours: Number(rawTiers[1]?.noticeHoursMin ?? ADMIN_VALUES.cancellationRefundTiers.tier2.minHours),
                maxHours: Number(rawTiers[1]?.noticeHoursMax ?? ADMIN_VALUES.cancellationRefundTiers.tier2.maxHours),
                refundPercent: Number(rawTiers[1]?.refundPercent ?? ADMIN_VALUES.cancellationRefundTiers.tier2.refundPercent),
              },
              tier3: {
                maxHours: Number(rawTiers[2]?.noticeHoursMax ?? ADMIN_VALUES.cancellationRefundTiers.tier3.maxHours),
                refundPercent: Number(rawTiers[2]?.refundPercent ?? ADMIN_VALUES.cancellationRefundTiers.tier3.refundPercent),
              },
            },
          }
        : {}),
      walletBalanceLimits: {
        nonKycMax:
          sys.walletBalanceLimits?.nonKycMax ??
          defs.nonKycMaxWalletBalance ??
          ADMIN_VALUES.walletBalanceLimits.nonKycMax,
        kycVerifiedMax: sys.walletBalanceLimits?.kycVerifiedMax ?? null,
      },
      wallet: {
        maxWalletBalance: sys.wallet?.maxWalletBalance ?? 50000,
      },
      commission: {
        minimumWithdrawalAmount:
          sys.commission?.minimumWithdrawalAmount ?? ADMIN_VALUES.commission.minimumWithdrawalAmount,
        minimumPayoutThreshold: sys.commission?.minimumPayoutThreshold ?? 100,
        serviceFee:
          sys.pricing?.flatServiceFeeAmount ??
          defs.serviceFeePerBooking ??
          ADMIN_VALUES.commission.serviceFee,
        platformFeePercentage:
          sys.commission?.platformFeePercentage ??
          defs.platformFeePercent ??
          defs.platformCommissionRate ??
          ADMIN_VALUES.commission.platformFeePercentage,
        paymentGatewayFeePercentage: sys.commission?.paymentGatewayFeePercentage ?? 2,
        taxPercentage: sys.commission?.taxPercentage ?? ADMIN_VALUES.commission.taxPercentage,
      },
      pricing: {
        baseHourlyRateLimit: sys.pricing?.baseHourlyRateLimit ?? { min: 200, max: 2000 },
        specialEventMultiplierLimit: sys.pricing?.specialEventMultiplierLimit ?? 2.0,
        cancellationFeePercentage:
          sys.pricing?.cancellationFeePercentage ??
          defs.cancellationFeePercentage ??
          ADMIN_VALUES.pricing.cancellationFeePercentage,
        flatServiceFeeAmount: sys.pricing?.flatServiceFeeAmount ?? 50,
        newCitySuggestedRateFallback: sys.pricing?.newCitySuggestedRateFallback ?? { min: 500, max: 900 },
      },
      serviceHours: {
        openTime: sys.serviceHours?.openTime ?? defs.serviceHoursOpen ?? '08:00',
        closeTime: sys.serviceHours?.closeTime ?? defs.serviceHoursClose ?? '23:00',
      },
      safety: {
        sosHoldToTriggerSeconds: sys.safety?.sosHoldToTriggerSeconds ?? 3,
      },
      customerInterestSelectionLimits: sys.customerInterestSelectionLimits ?? { min: 3, max: 10 },
      companionCategorySelectionLimits: sys.companionCategorySelectionLimits ?? { min: 1, max: 3 },
      companionServiceAreaLimits: sys.companionServiceAreaLimits ?? { min: 1, max: 8 },
      booking: sys.booking ?? { overlappingSessionConflictDetection: true },
      venue: {
        ...ADMIN_VALUES.venue,
        allowedPlaceTypes,
        items: placeTypes,
      },
      cities: bundle.cities || [],
      areas: bundle.areas || [],
      interests:
        Array.isArray(bundle.interests) && bundle.interests.length > 0
          ? bundle.interests
          : ADMIN_VALUES.activityCategories,
      languages: bundle.languages || [],
      spokenLanguages:
        Array.isArray(bundle.languages) && bundle.languages.length > 0
          ? bundle.languages
          : ADMIN_VALUES.spokenLanguages,
      appLanguages: bundle.appLanguages || [],
      ticketCategories:
        Array.isArray(bundle.ticketCategories) && bundle.ticketCategories.length > 0
          ? bundle.ticketCategories
          : ADMIN_VALUES.ticketCategories,
      incidentTypes:
        Array.isArray(bundle.incidentTypes) && bundle.incidentTypes.length > 0
          ? bundle.incidentTypes
          : ADMIN_VALUES.incidentTypes,
      reviewTags:
        Array.isArray(bundle.reviewTags) && bundle.reviewTags.length > 0
          ? bundle.reviewTags
          : ADMIN_VALUES.reviewTags,
      disputeReasons:
        Array.isArray(bundle.disputeReasons) && bundle.disputeReasons.length > 0
          ? bundle.disputeReasons
          : ADMIN_VALUES.disputeReasons,
      cancellationReasons:
        Array.isArray(bundle.cancellationReasons) && bundle.cancellationReasons.length > 0
          ? bundle.cancellationReasons
          : ADMIN_VALUES.cancellationReasons,
      kycDocumentTypes: bundle.kycDocumentTypes || [],
      kycDocTypes:
        Array.isArray(bundle.kycDocumentTypes) && bundle.kycDocumentTypes.length > 0
          ? bundle.kycDocumentTypes
          : ADMIN_VALUES.kycDocTypes,
      notificationCategories:
        Array.isArray(bundle.notificationCategories) && bundle.notificationCategories.length > 0
          ? bundle.notificationCategories
          : ADMIN_VALUES.notificationCategories,
      placeTypes,
      communicationStyles: bundle.communicationStyles || [],
      activityPaces: bundle.activityPaces || [],
      sessionDurations: bundle.sessionDurations || [],
      venues: bundle.venues || [],
      specialEvents: bundle.specialEvents || [],
      publishedPolicies: bundle.publishedPolicies || [],
      cityLaunches: bundle.cityLaunches || [],
      discoveryUi: bundle.discoveryUi || null,
      legalSettings: bundle.legalSettings || null,
      systemConfig: bundle.systemConfig || null,
      appConfig: bundle.appConfig || null,
      defaults: bundle.defaults || null,
    };
  }

  @Get('config')
  @ApiOperation({ summary: 'Get remote system configurations (force update, maintenance, legal URLs)' })
  async getConfig() {
    const bundle = await this.companionClient?.getMasterDataBundle().catch(() => null);
    const appCfg = bundle?.appConfig || {};
    const legal = bundle?.legalSettings || {};
    const policies = Array.isArray(bundle?.publishedPolicies) ? bundle.publishedPolicies : [];
    const findPolicyUrl = (key: string, fallback: string) => {
      if (key === 'TERMS_OF_SERVICE' && legal.termsUrl) return legal.termsUrl;
      if (key === 'PRIVACY_POLICY' && legal.privacyUrl) return legal.privacyUrl;
      return fallback;
    };

    const keyId = process.env.RAZORPAY_KEY_ID || '';
    const hasRazorpay = Boolean(keyId && process.env.RAZORPAY_KEY_SECRET);
    const isTestMode = keyId.startsWith('rzp_test_');
    const isProd = process.env.NODE_ENV === 'production';
    const isLiveMode = keyId.startsWith('rzp_live_') && process.env.ALLOW_LIVE_PAYMENTS === 'true' && isProd;
    const hasLiveCreditsApproved = process.env.ALLOW_LIVE_CREDIT_REFUNDS === 'true';
    const paymentsEnabled = hasRazorpay && (isTestMode || isLiveMode);
    const addMoneyMode = isTestMode && !isProd ? 'test' : isProd && hasLiveCreditsApproved ? 'live' : 'disabled';
    const creditRefundMode = isProd && hasLiveCreditsApproved ? 'live' : !isProd ? 'demo' : 'disabled';
    const features = {
      simulatedPayments: false,
      testModePayments: isTestMode && hasRazorpay,
      checkoutEnabled: paymentsEnabled,
      creditsOnly: true,
      addMoneyMode,
      creditRefundMode,
      walletTopupEnabled: addMoneyMode !== 'disabled' && paymentsEnabled,
      withdrawalsEnabled: false,
      refundsEnabled: paymentsEnabled,
      tipsEnabled: paymentsEnabled,
      sessionExtensionEnabled: paymentsEnabled,
      paymentMethodsEnabled: paymentsEnabled,
    };
    const adminValues = {
      ...SystemController.buildLiveAdminValues(bundle),
      paymentMode: isTestMode ? 'test' : isLiveMode ? 'live' : 'unconfigured',
      creditsOnly: true,
      addMoneyMode,
      creditRefundMode,
      testModeLabel: isTestMode ? 'TEST MODE – NO REAL CHARGE' : null,
      features,
    };

    return {
      minAppVersion: appCfg.minVersionAndroid || '1.0.0',
      currentAppVersion: appCfg.minVersionAndroid || '1.0.0',
      forceUpdate: Boolean(appCfg.forceUpdateAndroid || appCfg.forceUpdateIos),
      forceUpdateAndroid: Boolean(appCfg.forceUpdateAndroid),
      forceUpdateIos: Boolean(appCfg.forceUpdateIos),
      minVersionAndroid: appCfg.minVersionAndroid || '1.0.0',
      minVersionIos: appCfg.minVersionIos || '1.0.0',
      isMaintenanceMode: Boolean(appCfg.maintenanceMode),
      maintenanceMode: Boolean(appCfg.maintenanceMode),
      maintenanceMessage:
        appCfg.maintenanceMessage ||
        'We are currently performing scheduled maintenance. Please check back shortly.',
      maxDailyBookingsPerUser: appCfg.maxDailyBookingsPerUser ?? 5,
      supportEmail: legal.contactEmail || 'support@cobuddy.club',
      supportPhone: legal.supportPhone || '+91 80000 12345',
      policyUrls: {
        privacy: findPolicyUrl('PRIVACY_POLICY', 'https://cobuddy.club/privacy'),
        terms: findPolicyUrl('TERMS_OF_SERVICE', 'https://cobuddy.club/terms'),
        safety: 'https://cobuddy.club/safety',
        communityGuidelines: 'https://cobuddy.club/guidelines',
      },
      publishedPolicies: policies,
      features,
      adminValues,
    };
  }

  @Get('master-data')
  @ApiOperation({ summary: 'Get master categories, activities, languages, multipliers, review tags, and refund tiers' })
  getMasterData() {
    const bundle = this.companionClient?.getCachedMasterBundle();
    if (!bundle) return ADMIN_VALUES;
    return SystemController.buildLiveAdminValues(bundle);
  }

  @Get('master-data/live')
  @ApiOperation({ summary: 'Fetch fresh master data directly from Admin' })
  async getLiveMasterData() {
    const bundle = await this.companionClient?.getMasterDataBundle(true).catch(() => null);
    if (!bundle) return ADMIN_VALUES;
    return SystemController.buildLiveAdminValues(bundle);
  }

  @Get('status')
  @ApiOperation({ summary: 'Get server health and uptime status' })
  getStatus() {
    return {
      status: 'operational',
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      service: 'cobuddy-customer-backend',
    };
  }
}
