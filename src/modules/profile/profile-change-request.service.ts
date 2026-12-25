import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  calculateExactAge,
  parseStrictDdMmYyyy,
} from '../../common/utils/field-validation.util';
import type {
  CreateProfileChangeRequestDto,
  ProfileChangeDecisionDto,
} from './dto/profile-change-request.dto';

@Injectable()
export class ProfileChangeRequestService {
  private readonly logger = new Logger(ProfileChangeRequestService.name);

  constructor(private readonly prisma: PrismaService) {}

  async listMine(customerId: string) {
    const items = await this.prisma.customerProfileChangeRequest.findMany({
      where: { applicantId: customerId, applicantType: 'CUSTOMER' },
      orderBy: { createdAt: 'desc' },
      take: 25,
    });
    return { items };
  }

  async createRequest(customerId: string, dto: CreateProfileChangeRequestDto) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: {
        id: true,
        name: true,
        phone: true,
        dob: true,
        age: true,
        gender: true,
        city: true,
        photoUrl: true,
        kycStatus: true,
      },
    });
    if (!customer) throw new NotFoundException('Customer not found');

    const requestedFields: Record<string, string | number> = {};
    if (dto.name !== undefined && dto.name !== customer.name) {
      requestedFields.name = dto.name;
    }
    if (dto.dob !== undefined && dto.dob !== customer.dob) {
      const parsedDob = parseStrictDdMmYyyy(dto.dob);
      if (!parsedDob) {
        throw new BadRequestException('Enter a valid date of birth in DD/MM/YYYY format.');
      }
      const computedAge = calculateExactAge(parsedDob);
      if (computedAge < 18 || computedAge > 120) {
        throw new BadRequestException('You must be at least 18 years old to use KoBuddy.');
      }
      requestedFields.dob = dto.dob;
      requestedFields.age = computedAge;
    }
    if (dto.gender !== undefined && dto.gender !== customer.gender) {
      requestedFields.gender = dto.gender;
    }
    if (dto.photoUrl !== undefined && dto.photoUrl !== customer.photoUrl) {
      requestedFields.photoUrl = dto.photoUrl;
    }

    if (Object.keys(requestedFields).length === 0) {
      throw new BadRequestException(
        'Provide at least one changed identity field (legal name, DOB, gender, or profile photo) to request review.',
      );
    }

    const existingPending = await this.prisma.customerProfileChangeRequest.findFirst({
      where: {
        applicantId: customerId,
        applicantType: 'CUSTOMER',
        status: 'PENDING_REVIEW',
      },
    });
    if (existingPending) {
      throw new ConflictException(
        'You already have a profile change request pending review. Wait for the current decision before submitting another.',
      );
    }

    const previousSnapshot = {
      name: customer.name ?? null,
      dob: customer.dob ?? null,
      age: customer.age ?? null,
      gender: customer.gender ?? null,
      photoUrl: customer.photoUrl ?? null,
    };

    const hasPhoto = requestedFields.photoUrl !== undefined;
    const faceMatchStatus = hasPhoto ? 'pending_review' : null;
    const nowIso = new Date().toISOString();

    const created = await this.prisma.customerProfileChangeRequest.create({
      data: {
        applicantType: 'CUSTOMER',
        applicantId: customerId,
        requestedFields,
        previousSnapshot,
        reason: dto.reason || null,
        status: 'PENDING_REVIEW',
        faceMatchStatus,
        auditLog: [
          {
            action: 'SUBMITTED',
            actor: customerId,
            timestamp: nowIso,
            notes: dto.reason || `Requested change to: ${Object.keys(requestedFields).join(', ')}`,
          },
        ],
      },
    });

    // Notify customer immediately; previous approved identity & kycStatus remain untouched.
    await this.prisma.customerNotification
      ?.create?.({
        data: {
          customerId,
          title: 'Profile Change Submitted for Review',
          description:
            'Re-verification required. Your existing verified identity remains active until authorized review approves your request.',
          category: 'kyc',
          icon: 'shield-sync-outline',
          route: 'EditProfileScreen',
        },
      })
      .catch(() => {});

    const adminSynced = await this.syncToAdmin(created, customer);
    return {
      request: created,
      adminSynced,
      message:
        'Change request submitted for review. Your current verified identity and booking access stay unchanged until review completes.',
    };
  }

  async applyAdminDecision(requestId: string, dto: ProfileChangeDecisionDto) {
    const decision = String(dto.status || '').toUpperCase();
    if (decision !== 'APPROVED' && decision !== 'REJECTED') {
      throw new BadRequestException('Decision status must be APPROVED or REJECTED.');
    }

    const existing = await this.prisma.customerProfileChangeRequest.findUnique({
      where: { id: requestId },
    });
    if (!existing) throw new NotFoundException('Profile change request not found');
    if (existing.status !== 'PENDING_REVIEW') {
      return {
        success: true,
        alreadyDecided: true,
        status: existing.status,
        request: existing,
      };
    }

    const now = new Date();
    const existingAudit = Array.isArray(existing.auditLog) ? (existing.auditLog as any[]) : [];
    const nextAudit = [
      ...existingAudit,
      {
        action: `DECISION_${decision}`,
        actor: dto.reviewedByName || dto.reviewedByStaffId || 'admin',
        actorId: dto.reviewedByStaffId || null,
        timestamp: now.toISOString(),
        notes: dto.reviewNotes || null,
      },
    ];

    const updatedRequest = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.customerProfileChangeRequest.updateMany({
        where: { id: requestId, status: 'PENDING_REVIEW' },
        data: {
          status: decision,
          reviewNotes: dto.reviewNotes || null,
          reviewedByStaffId: dto.reviewedByStaffId || null,
          reviewedByName: dto.reviewedByName || null,
          faceMatchStatus: dto.faceMatchStatus ?? existing.faceMatchStatus,
          decidedAt: now,
          auditLog: nextAudit,
        },
      });
      if (!claim.count) {
        return null;
      }

      if (decision === 'APPROVED') {
        const reqFields = (existing.requestedFields as Record<string, any>) || {};
        const patch: Record<string, any> = {};
        if (typeof reqFields.name === 'string') patch.name = reqFields.name;
        if (typeof reqFields.dob === 'string') patch.dob = reqFields.dob;
        if (typeof reqFields.age === 'number') patch.age = reqFields.age;
        if (typeof reqFields.gender === 'string') patch.gender = reqFields.gender;
        if (typeof reqFields.photoUrl === 'string') patch.photoUrl = reqFields.photoUrl;

        if (Object.keys(patch).length > 0) {
          // Keep existing kycStatus intact; authorized reviewer approved the updated identity.
          await tx.customer.update({
            where: { id: existing.applicantId },
            data: patch,
          });
        }
      }

      await tx.customerNotification?.create?.({
        data: {
          customerId: existing.applicantId,
          title:
            decision === 'APPROVED'
              ? 'Profile Change Approved'
              : 'Profile Change Declined',
          description:
            decision === 'APPROVED'
              ? 'Your requested identity/photo changes were approved and applied to your profile.'
              : dto.reviewNotes
                ? `Your requested change was declined: ${dto.reviewNotes}. Your previous verified identity remains active.`
                : 'Your requested change was declined. Your previous verified identity remains active.',
          category: 'kyc',
          icon: decision === 'APPROVED' ? 'shield-check' : 'shield-alert-outline',
          route: 'EditProfileScreen',
        },
      });

      return tx.customerProfileChangeRequest.findUnique({ where: { id: requestId } });
    });

    if (!updatedRequest) {
      const fresh = await this.prisma.customerProfileChangeRequest.findUnique({
        where: { id: requestId },
      });
      return {
        success: true,
        alreadyDecided: true,
        status: fresh?.status,
        request: fresh,
      };
    }

    return {
      success: true,
      alreadyDecided: false,
      status: updatedRequest.status,
      request: updatedRequest,
    };
  }

  private async syncToAdmin(request: any, customer: any): Promise<boolean> {
    const adminUrl = process.env.ADMIN_API_URL?.trim();
    const secret = process.env.INTERNAL_SERVICE_SECRET?.trim();
    if (!adminUrl || !secret) return false;
    try {
      const res = await fetch(
        `${adminUrl.replace(/\/+$/, '')}/api/internal/profile-change-requests/sync`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Service-Key': secret,
          },
          body: JSON.stringify({
            id: request.id,
            applicantType: 'CUSTOMER',
            applicantId: customer.id,
            applicantName: customer.name || 'CoBuddy Member',
            applicantPhone: customer.phone,
            cityName: customer.city || undefined,
            requestedFields: request.requestedFields,
            previousSnapshot: request.previousSnapshot,
            reason: request.reason || undefined,
            status: request.status,
            faceMatchStatus: request.faceMatchStatus || undefined,
            createdAt: request.createdAt instanceof Date ? request.createdAt.toISOString() : request.createdAt,
          }),
          signal: AbortSignal.timeout(12_000),
        },
      );
      if (!res.ok) {
        this.logger.warn(`Admin sync for profile change ${request.id} returned HTTP ${res.status}`);
      }
      return res.ok;
    } catch (err: any) {
      this.logger.warn(`Admin sync failed for profile change ${request.id}: ${err?.message || 'unknown'}`);
      return false;
    }
  }
}
