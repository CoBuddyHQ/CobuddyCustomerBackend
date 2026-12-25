import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CompanionClientService } from '../companion-client/companion-client.service';
import {
  UpdateProfileDto,
  CompleteOnboardingDto,
  SubmitLegalConsentDto,
  AcceptedPolicyItemDto,
} from './dto/profile.dto';
import {
  calculateExactAge,
  parseStrictDdMmYyyy,
} from '../../common/utils/field-validation.util';

@Injectable()
export class ProfileService {
  private readonly logger = new Logger(ProfileService.name);

  constructor(
    private prisma: PrismaService,
    @Optional() private readonly companionClient?: CompanionClientService,
  ) {}

  private async buildEnrichedProfile(customer: any) {
    const [reviewsCount, totalSessions] = await Promise.all([
      this.prisma.customerReview?.count?.({ where: { customerId: customer.id } }).catch(() => 0) ?? Promise.resolve(0),
      this.prisma.customerBooking?.count?.({ where: { customerId: customer.id, status: 'completed' } }).catch(() => 0) ?? Promise.resolve(0),
    ]);
    return this.buildProfileResponse(customer, { reviewsCount, totalSessions });
  }

  async getProfile(customerId: string) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      include: {
        settings: true,
        wallet: true,
      },
    });
    if (!customer) throw new NotFoundException('Customer not found');
    return this.buildEnrichedProfile(customer);
  }

  async updateProfile(customerId: string, dto: UpdateProfileDto) {
    const existing = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: {
        isOnboardingComplete: true,
        onboardingStep: true,
        kycStatus: true,
        name: true,
        dob: true,
        age: true,
        gender: true,
      },
    });

    if (existing?.kycStatus === 'verified') {
      const triesChangingLockedField =
        (dto.name !== undefined && dto.name !== existing.name) ||
        (dto.dob !== undefined && dto.dob !== existing.dob) ||
        (dto.age !== undefined && dto.age !== existing.age) ||
        (dto.gender !== undefined && dto.gender !== existing.gender);
      if (triesChangingLockedField) {
        throw new ConflictException(
          'Legal name, date of birth, age, and gender are locked after KYC verification. Contact support to request a correction.',
        );
      }
    }

    let computedAgeFromDob: number | undefined;
    if (dto.dob !== undefined) {
      const parsedDob = parseStrictDdMmYyyy(dto.dob);
      if (!parsedDob) {
        throw new BadRequestException('Enter a valid date of birth in DD/MM/YYYY format.');
      }
      computedAgeFromDob = calculateExactAge(parsedDob);
      if (computedAgeFromDob < 18 || computedAgeFromDob > 120) {
        throw new BadRequestException('You must be at least 18 years old to use KoBuddy.');
      }
      if (dto.age !== undefined && dto.age !== computedAgeFromDob) {
        throw new BadRequestException('Entered age does not match your date of birth.');
      }
    } else if (dto.age !== undefined && existing?.dob) {
      const existingDob = parseStrictDdMmYyyy(existing.dob);
      if (existingDob && calculateExactAge(existingDob) !== dto.age) {
        throw new BadRequestException('Entered age does not match your saved date of birth.');
      }
    }

    const effectiveAge = dto.age ?? computedAgeFromDob;
    const earlySteps = new Set([undefined, null, 'legal_consent', 'location', 'notification', 'profile_setup']);
    const shouldAdvanceToInterests =
      !existing?.isOnboardingComplete &&
      existing?.onboardingStep !== 'completed' &&
      earlySteps.has(existing?.onboardingStep as any);

    const customer = await this.prisma.customer.update({
      where: { id: customerId },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.bio !== undefined && { bio: dto.bio }),
        ...(effectiveAge !== undefined && { age: effectiveAge }),
        ...(dto.dob !== undefined && { dob: dto.dob }),
        ...(dto.gender !== undefined && { gender: dto.gender }),
        ...(dto.city !== undefined && { city: dto.city }),
        ...(dto.photoUrl !== undefined && { photoUrl: dto.photoUrl }),
        ...(shouldAdvanceToInterests ? { onboardingStep: 'interests' } : {}),
      },
      include: { settings: true, wallet: true },
    });
    this.syncCustomerToAdmin(customer);
    return this.buildEnrichedProfile(customer);
  }

  async completeOnboarding(customerId: string, dto: CompleteOnboardingDto) {
    const customer = await this.prisma.customer.update({
      where: { id: customerId },
      data: {
        isOnboardingComplete: true,
        onboardingStep: 'completed',
        ...(dto.name && { name: dto.name }),
        ...(dto.city && { city: dto.city }),
        ...(dto.gender && { gender: dto.gender }),
        ...(dto.age && { age: dto.age }),
      },
      include: { settings: true, wallet: true },
    });
    this.syncCustomerToAdmin(customer);
    return { message: 'Onboarding complete', customer: await this.buildEnrichedProfile(customer) };
  }

  private syncCustomerToAdmin(customer: any) {
    const adminUrl = process.env.ADMIN_API_URL;
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!adminUrl || !secret || !customer?.id || !customer?.phone) return;
    fetch(`${adminUrl.replace(/\/+$/, '')}/api/internal/customers/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': secret,
      },
      body: JSON.stringify({
        id: customer.id,
        name: customer.name || 'CoBuddy Member',
        phone: customer.phone,
        email: customer.email || undefined,
        city: customer.city || undefined,
        gender: customer.gender || undefined,
        dob: customer.dob || undefined,
        age: customer.age ?? undefined,
        photoUrl: customer.photoUrl ?? undefined,
        bio: customer.bio ?? undefined,
        locationAddress: customer.locationAddress ?? undefined,
        locationPermissionGranted: customer.locationPermissionGranted ?? undefined,
        onboardingStep: customer.onboardingStep || undefined,
        kycStatus: customer.kycStatus,
        accountStatus: customer.accountStatus,
      }),
      signal: AbortSignal.timeout(12000),
    }).catch(() => {});
  }

  async updatePhoto(customerId: string, photoUrl: string) {
    const customer = await this.prisma.customer.update({
      where: { id: customerId },
      data: { photoUrl },
    });
    this.syncCustomerToAdmin(customer);
    return { photoUrl: customer.photoUrl, avatar: customer.photoUrl };
  }

  async deletePhoto(customerId: string) {
    const customer = await this.prisma.customer.update({
      where: { id: customerId },
      data: { photoUrl: null },
    });
    this.syncCustomerToAdmin(customer);
    return { message: 'Photo removed' };
  }

  async getCompletionStatus(customerId: string) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: {
        name: true,
        bio: true,
        photoUrl: true,
        city: true,
        age: true,
        gender: true,
        kycStatus: true,
      },
    });
    if (!customer) throw new NotFoundException('Customer not found');

    const steps = {
      name: !!customer.name,
      bio: !!customer.bio,
      photo: !!customer.photoUrl,
      city: !!customer.city,
      age: !!customer.age,
      gender: !!customer.gender,
      kyc: customer.kycStatus === 'verified',
    };

    const completed = Object.values(steps).filter(Boolean).length;
    const total = Object.keys(steps).length;
    const percentage = Math.round((completed / total) * 100);

    return { steps, completed, total, percentage };
  }

  async updateLocation(customerId: string, data: any) {
    const customer = await this.prisma.customer.update({
      where: { id: customerId },
      data: {
        ...(data.city && { city: data.city }),
        ...(data.latitude !== undefined && { latitude: Number(data.latitude) }),
        ...(data.longitude !== undefined && { longitude: Number(data.longitude) }),
        ...(data.address && { locationAddress: data.address }),
        locationPermissionGranted: data.permissionGranted ?? !data.skipped,
        onboardingStep: 'notification',
      },
    });
    this.syncCustomerToAdmin(customer);
    return {
      success: true,
      message: data.skipped ? 'Location step skipped' : 'Location updated successfully',
      city: customer.city,
      latitude: customer.latitude,
      longitude: customer.longitude,
      locationPermissionGranted: customer.locationPermissionGranted,
      onboardingStep: customer.onboardingStep,
    };
  }

  async skipLocation(customerId: string) {
    const customer = await this.prisma.customer.update({
      where: { id: customerId },
      data: {
        locationPermissionGranted: false,
        onboardingStep: 'notification',
      },
    });
    this.syncCustomerToAdmin(customer);
    return {
      success: true,
      message: 'Location step skipped',
      locationPermissionGranted: false,
      onboardingStep: customer.onboardingStep,
    };
  }

  async updateInterests(customerId: string, interests: string[]) {
    const existing = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: { isOnboardingComplete: true, onboardingStep: true },
    });
    const shouldAdvanceStep =
      !existing?.isOnboardingComplete && existing?.onboardingStep !== 'completed';
    const customer = await this.prisma.customer.update({
      where: { id: customerId },
      data: {
        interests,
        ...(shouldAdvanceStep ? { onboardingStep: 'safety_tutorial' } : {}),
      },
    });
    return { success: true, message: 'Interests updated successfully', interests: customer.interests };
  }

  async getLegalConsentStatus(customerId: string) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: {
        id: true,
        tosAccepted: true,
        tosAcceptedAt: true,
        privacyAccepted: true,
        privacyAcceptedAt: true,
        communityGuidelinesAccepted: true,
        communityGuidelinesAcceptedAt: true,
        safetyAgreementAccepted: true,
        safetyAgreementAcceptedAt: true,
        onboardingStep: true,
        isOnboardingComplete: true,
      },
    });
    if (!customer) throw new NotFoundException('Customer not found');

    const bundle = await this.companionClient?.getMasterDataBundle().catch(() => null);
    const publishedPolicies = Array.isArray(bundle?.publishedPolicies) ? bundle.publishedPolicies : [];

    return {
      customerId: customer.id,
      tosAccepted: customer.tosAccepted,
      tosAcceptedAt: customer.tosAcceptedAt,
      privacyAccepted: customer.privacyAccepted,
      privacyAcceptedAt: customer.privacyAcceptedAt,
      communityGuidelinesAccepted: customer.communityGuidelinesAccepted,
      communityGuidelinesAcceptedAt: customer.communityGuidelinesAcceptedAt,
      safetyAgreementAccepted: customer.safetyAgreementAccepted,
      safetyAgreementAcceptedAt: customer.safetyAgreementAcceptedAt,
      allAccepted:
        Boolean(customer.tosAccepted) &&
        Boolean(customer.privacyAccepted) &&
        Boolean(customer.safetyAgreementAccepted) &&
        Boolean(customer.communityGuidelinesAccepted),
      onboardingStep: customer.onboardingStep,
      isOnboardingComplete: customer.isOnboardingComplete,
      publishedPolicies,
    };
  }

  async submitLegalConsent(
    customerId: string,
    dto: SubmitLegalConsentDto,
    meta?: { ipAddress?: string; userAgent?: string; requestId?: string },
  ) {
    const existing = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: {
        id: true,
        name: true,
        phone: true,
        tosAccepted: true,
        tosAcceptedAt: true,
        privacyAccepted: true,
        privacyAcceptedAt: true,
        communityGuidelinesAccepted: true,
        communityGuidelinesAcceptedAt: true,
        safetyAgreementAccepted: true,
        safetyAgreementAcceptedAt: true,
        onboardingStep: true,
        isOnboardingComplete: true,
      },
    });
    if (!existing) throw new NotFoundException('Customer not found');

    const hasExplicitRejection =
      dto?.tosAccepted === false ||
      dto?.privacyAccepted === false ||
      dto?.safetyAgreementAccepted === false ||
      dto?.communityGuidelinesAccepted === false;
    if (hasExplicitRejection) {
      throw new BadRequestException(
        'All required Terms of Service, Privacy Policy, and Safety Agreement items must be accepted.',
      );
    }

    const allFlag = dto?.allAccepted === true;
    const tosAccepted = allFlag || dto?.tosAccepted === true;
    const privacyAccepted = allFlag || dto?.privacyAccepted === true;
    const safetyAgreementAccepted = allFlag || dto?.safetyAgreementAccepted === true;
    const communityGuidelinesAccepted =
      allFlag ||
      dto?.communityGuidelinesAccepted === true ||
      (tosAccepted && privacyAccepted && safetyAgreementAccepted);

    if (!tosAccepted || !privacyAccepted || !safetyAgreementAccepted || !communityGuidelinesAccepted) {
      throw new BadRequestException(
        'All required Terms of Service, Privacy Policy, and Safety Agreement items must be accepted.',
      );
    }

    const submittedItems: AcceptedPolicyItemDto[] = Array.isArray(dto?.acceptedPolicies) && dto.acceptedPolicies.length > 0
      ? dto.acceptedPolicies
      : Array.isArray(dto?.policyConsents) && dto.policyConsents.length > 0
        ? dto.policyConsents
        : [];

    let verifiedPolicies: Array<{ policyId?: string; docKey?: string; version?: string }> = [];
    let adminAuditSynced = false;

    if (this.companionClient) {
      const bundle = await this.companionClient.getMasterDataBundle(true).catch(() => null);
      const publishedPolicies: Array<{ id: string; docKey: string; version: string }> = Array.isArray(
        bundle?.publishedPolicies,
      )
        ? bundle.publishedPolicies
        : [];

      if (submittedItems.length > 0) {
        if (publishedPolicies.length === 0) {
          throw new ConflictException(
            'Unable to verify current published policies from Admin. Please try again shortly.',
          );
        }
        const matchedIds = new Set<string>();
        for (const item of submittedItems) {
          const match = publishedPolicies.find((p) => {
            if (item.policyId && item.version) {
              return p.id === item.policyId && String(p.version) === String(item.version);
            }
            if (item.docKey && item.version) {
              return p.docKey === item.docKey && String(p.version) === String(item.version);
            }
            return false;
          });
          if (!match) {
            throw new ConflictException(
              `Policy ${item.docKey || item.policyId || 'document'} version ${item.version || 'unknown'} is outdated or invalid. Please review the latest policies.`,
            );
          }
          if (!matchedIds.has(match.id)) {
            matchedIds.add(match.id);
            verifiedPolicies.push({
              policyId: match.id,
              docKey: match.docKey,
              version: String(match.version),
            });
          }
        }
        const missingPublished = publishedPolicies.filter((p) => !matchedIds.has(p.id));
        if (missingPublished.length > 0) {
          throw new BadRequestException(
            `Please accept all active published policies (${missingPublished.map((p) => p.docKey).join(', ')}).`,
          );
        }
      } else if (publishedPolicies.length > 0) {
        verifiedPolicies = publishedPolicies.map((p) => ({
          policyId: p.id,
          docKey: p.docKey,
          version: String(p.version),
        }));
      }

      if (verifiedPolicies.length > 0) {
        const syncResult = await this.companionClient.syncLegalConsentToAdmin({
          userId: customerId,
          userType: 'CUSTOMER',
          userName: existing.name || undefined,
          userPhone: existing.phone || undefined,
          policies: verifiedPolicies,
          acceptedAt: (existing.tosAcceptedAt || new Date()).toISOString(),
          ipAddress: meta?.ipAddress,
          userAgent: meta?.userAgent,
          requestId: meta?.requestId,
          idempotencyKey: dto?.idempotencyKey,
        });
        adminAuditSynced = Boolean(syncResult?.success);
      }
    }

    const alreadyAcceptedLocal =
      Boolean(existing.tosAccepted) &&
      Boolean(existing.privacyAccepted) &&
      Boolean(existing.communityGuidelinesAccepted) &&
      Boolean(existing.safetyAgreementAccepted);
    const now = new Date();
    const shouldAdvanceStep = !existing.onboardingStep || existing.onboardingStep === 'legal_consent';

    const customer = await this.prisma.customer.update({
      where: { id: customerId },
      data: {
        tosAccepted: true,
        tosAcceptedAt: existing.tosAccepted && existing.tosAcceptedAt ? existing.tosAcceptedAt : now,
        privacyAccepted: true,
        privacyAcceptedAt: existing.privacyAccepted && existing.privacyAcceptedAt ? existing.privacyAcceptedAt : now,
        communityGuidelinesAccepted: true,
        communityGuidelinesAcceptedAt:
          existing.communityGuidelinesAccepted && existing.communityGuidelinesAcceptedAt
            ? existing.communityGuidelinesAcceptedAt
            : now,
        safetyAgreementAccepted: true,
        safetyAgreementAcceptedAt:
          existing.safetyAgreementAccepted && existing.safetyAgreementAcceptedAt
            ? existing.safetyAgreementAcceptedAt
            : now,
        onboardingStep: shouldAdvanceStep ? 'location' : existing.onboardingStep,
      },
    });

    this.logger.log(
      `[LegalConsent] [${meta?.requestId || 'no-req-id'}] Customer ${customerId} accepted (${verifiedPolicies.length} policies, alreadyAccepted=${alreadyAcceptedLocal}, adminAuditSynced=${adminAuditSynced})`,
    );

    return {
      success: true,
      alreadyAccepted: alreadyAcceptedLocal,
      adminAuditSynced,
      requestId: meta?.requestId || null,
      acceptedPolicies: verifiedPolicies,
      message: alreadyAcceptedLocal
        ? 'Legal consent already recorded.'
        : 'Legal consent recorded successfully.',
      onboardingStep: customer.onboardingStep,
      customer: this.buildProfileResponse(customer),
    };
  }

  async getOnboardingProgress(customerId: string) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      include: { trustedContacts: true },
    });
    if (!customer) throw new NotFoundException('Customer not found');

    const completedSteps: string[] = [];
    if (customer.safetyAgreementAccepted || customer.tosAccepted) completedSteps.push('legal_consent');
    if (
      customer.city ||
      customer.locationPermissionGranted ||
      customer.onboardingStep === 'notification' ||
      customer.onboardingStep === 'profile_setup' ||
      customer.onboardingStep === 'interests' ||
      customer.onboardingStep === 'safety_tutorial' ||
      customer.onboardingStep === 'trusted_contacts'
    ) {
      completedSteps.push('location');
    }
    if (
      (customer.name && customer.gender) ||
      customer.onboardingStep === 'interests' ||
      customer.onboardingStep === 'safety_tutorial' ||
      customer.onboardingStep === 'trusted_contacts'
    ) {
      completedSteps.push('profile_setup');
    }
    if (
      (customer.interests && customer.interests.length > 0) ||
      customer.onboardingStep === 'safety_tutorial' ||
      customer.onboardingStep === 'trusted_contacts'
    ) {
      completedSteps.push('interests');
    }
    if (
      (customer.trustedContacts && customer.trustedContacts.length > 0) ||
      customer.onboardingStep === 'completed'
    ) {
      completedSteps.push('trusted_contacts');
    }
    if (customer.isOnboardingComplete) completedSteps.push('completed');

    let currentStep = customer.onboardingStep || 'legal_consent';
    if (customer.isOnboardingComplete) {
      currentStep = 'completed';
    }

    return {
      isOnboardingComplete: customer.isOnboardingComplete,
      currentStep,
      completedSteps,
      customer: this.buildProfileResponse(customer),
    };
  }

  private buildProfileResponse(
    customer: any,
    stats?: { reviewsCount?: number; totalSessions?: number },
  ) {
    const completedSteps = [
      Boolean(customer.name),
      Boolean(customer.bio),
      Boolean(customer.photoUrl),
      Boolean(customer.city),
      Boolean(customer.age),
      Boolean(customer.gender),
      customer.kycStatus === 'verified',
    ].filter(Boolean).length;
    const profileCompleteness = Math.round((completedSteps / 7) * 100);
    const totalSessions = stats?.totalSessions ?? 0;
    const reviewsCount = stats?.reviewsCount ?? 0;
    const trustScore = Math.min(
      100,
      Math.round(
        40 +
          (customer.kycStatus === 'verified' ? 30 : 0) +
          profileCompleteness * 0.2 +
          Math.min(10, totalSessions * 2),
      ),
    );

    return {
      id: customer.id,
      phone: customer.phone,
      countryCode: customer.countryCode,
      name: customer.name,
      bio: customer.bio,
      age: customer.age,
      dob: customer.dob,
      gender: customer.gender,
      city: customer.city,
      photoUrl: customer.photoUrl,
      avatar: customer.photoUrl,
      interests: customer.interests || [],
      spokenLanguages: customer.spokenLanguages || ['English', 'Hindi'],
      kycStatus: customer.kycStatus,
      accountStatus: customer.accountStatus,
      isOnboardingComplete: customer.isOnboardingComplete,
      referralCode: customer.referralCode,
      trustScore,
      reviewsCount,
      totalSessions,
      profileCompleteness,
      createdAt: customer.createdAt,
      wallet: customer.wallet ? {
        balance: customer.wallet.balance,
        pendingRefunds: customer.wallet.pendingRefunds,
        escrowHeld: customer.wallet.escrowHeld,
        kycStatus: customer.kycStatus,
      } : null,
    };
  }
}
