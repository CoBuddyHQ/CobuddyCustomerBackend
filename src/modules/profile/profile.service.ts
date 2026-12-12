import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { UpdateProfileDto, CompleteOnboardingDto } from './dto/profile.dto';

@Injectable()
export class ProfileService {
  constructor(private prisma: PrismaService) {}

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
        kyc: true,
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
      select: { isOnboardingComplete: true, onboardingStep: true },
    });
    const customer = await this.prisma.customer.update({
      where: { id: customerId },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.bio !== undefined && { bio: dto.bio }),
        ...(dto.age !== undefined && { age: dto.age }),
        ...(dto.dob !== undefined && { dob: dto.dob }),
        ...(dto.gender !== undefined && { gender: dto.gender }),
        ...(dto.city !== undefined && { city: dto.city }),
        ...(dto.photoUrl !== undefined && { photoUrl: dto.photoUrl }),
        ...(existing?.isOnboardingComplete ? {} : { onboardingStep: 'interests' }),
      },
      include: { kyc: true, settings: true, wallet: true },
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
      include: { kyc: true, settings: true, wallet: true },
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
    return { photoUrl: customer.photoUrl };
  }

  async deletePhoto(customerId: string) {
    await this.prisma.customer.update({
      where: { id: customerId },
      data: { photoUrl: null },
    });
    return { message: 'Photo removed' };
  }

  async getCompletionStatus(customerId: string) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      include: { kyc: true },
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
    return {
      success: true,
      message: 'Location step skipped',
      locationPermissionGranted: false,
      onboardingStep: customer.onboardingStep,
    };
  }

  async updateInterests(customerId: string, interests: string[]) {
    const customer = await this.prisma.customer.update({
      where: { id: customerId },
      data: { 
        interests,
        onboardingStep: 'safety_tutorial',
      },
    });
    return { success: true, message: 'Interests updated successfully', interests: customer.interests };
  }

  async submitLegalConsent(customerId: string, dto: any) {
    const customer = await this.prisma.customer.update({
      where: { id: customerId },
      data: {
        tosAccepted: dto.tosAccepted ?? true,
        tosAcceptedAt: new Date(),
        privacyAccepted: dto.privacyAccepted ?? true,
        privacyAcceptedAt: new Date(),
        communityGuidelinesAccepted: dto.communityGuidelinesAccepted ?? true,
        communityGuidelinesAcceptedAt: new Date(),
        safetyAgreementAccepted: dto.safetyAgreementAccepted ?? true,
        safetyAgreementAcceptedAt: new Date(),
        onboardingStep: 'location',
      },
    });

    return {
      success: true,
      message: 'Legal consent recorded successfully',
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
