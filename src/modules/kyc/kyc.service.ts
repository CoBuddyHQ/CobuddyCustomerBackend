import { Injectable, BadRequestException, NotFoundException, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SubmitKycDocumentDto } from './dto/kyc.dto';

@Injectable()
export class KycService {
  private readonly logger = new Logger(KycService.name);

  constructor(private prisma: PrismaService) {}

  async authorizeFile(customerId: string, folder: string, filename: string) {
    if (!['documents', 'selfies', 'liveness'].includes(folder) ||
      !/^[a-f0-9-]{36}\.(jpe?g|png|mp4|mov)$/i.test(filename)) {
      throw new NotFoundException('Document not found');
    }
    const record = await this.prisma.customerKyc.findUnique({ where: { customerId } });
    const urls = record ? [record.frontDocUrl, record.backDocUrl, record.selfieUrl, record.livenessUrl] : [];
    if (!urls.includes(`/api/v1/kyc/files/${folder}/${filename}`) &&
      !urls.includes(`/uploads/kyc/${folder}/${filename}`)) throw new NotFoundException('Document not found');
  }

  async getStatus(customerId: string) {
    const kyc = await this.prisma.customerKyc.findUnique({
      where: { customerId },
    });
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: { kycStatus: true },
    });

    const status = customer?.kycStatus ?? 'unverified';
    const documentSubmitted = Boolean(kyc?.docNumber || kyc?.frontDocUrl);
    const selfieSubmitted = Boolean(kyc?.selfieUrl);
    const livenessSubmitted = Boolean(kyc?.livenessUrl);

    let currentStep: 'DOCUMENT' | 'SELFIE' | 'LIVENESS' | 'PENDING_REVIEW' | 'VERIFIED' | 'REJECTED' | 'RESUBMISSION_REQUIRED' = 'DOCUMENT';
    if (status === 'verified') {
      currentStep = 'VERIFIED';
    } else if (status === 'rejected') {
      currentStep = 'REJECTED';
    } else if (!documentSubmitted) {
      currentStep = 'DOCUMENT';
    } else if (!selfieSubmitted) {
      currentStep = 'SELFIE';
    } else if (process.env.ENABLE_KYC_LIVENESS === 'true' && !livenessSubmitted) {
      currentStep = 'LIVENESS';
    } else {
      currentStep = 'PENDING_REVIEW';
    }

    const maskedKyc = kyc
      ? {
          ...kyc,
          docNumber:
            kyc.docNumber && kyc.docNumber.length > 4
              ? `****${kyc.docNumber.slice(-4)}`
              : '****',
        }
      : null;

    return {
      status,
      currentStep,
      documentSubmitted,
      selfieSubmitted,
      livenessSubmitted,
      kyc: maskedKyc,
    };
  }

  async submitDocument(
    customerId: string,
    dto: SubmitKycDocumentDto,
    frontDocUrl?: string,
    backDocUrl?: string,
  ) {
    try {
      const rawType = (dto.docType || dto.documentType || 'AADHAAR').toUpperCase();
      const docType = rawType === 'DRIVING_LICENSE' ? 'DL' : rawType;
      const rawDocNum = dto.docNumber || dto.documentNumber;
      if (!rawDocNum || !rawDocNum.trim()) {
        throw new BadRequestException('Document number is required');
      }
      const docNumber = rawDocNum.trim();
      const legalName = dto.legalName.trim();

      const finalFront = frontDocUrl;
      if (!finalFront) {
        throw new BadRequestException('Front document image or file is required');
      }
      const finalBack = backDocUrl || null;

      // Mask PII in logs: show only doc type + last-4 of docNumber
      const maskedDoc = docNumber.length > 4 ? `****${docNumber.slice(-4)}` : '****';
      this.logger.log(`KYC document evidence received for customer ${customerId} (type ${docType}, number ${maskedDoc}).`);

      // Upsert KYC record
      const kyc = await this.prisma.customerKyc.upsert({
        where: { customerId },
        create: {
          customerId,
          docType: docType as any,
          docNumber,
          legalName,
          frontDocUrl: finalFront,
          backDocUrl: finalBack,
          status: 'pending',
          submittedAt: new Date(),
        },
        update: {
          docType: docType as any,
          docNumber,
          legalName,
          frontDocUrl: finalFront,
          backDocUrl: finalBack,
          status: 'pending',
          submittedAt: new Date(),
        },
      });

      // Update customer status to pending
      await this.prisma.customer.update({
        where: { id: customerId },
        data: { kycStatus: 'pending' },
      });

      this.logger.log('KYC document evidence stored; syncing to Admin verification queue.');
      this.syncToAdmin(customerId).catch((err) => {
        this.logger.warn(`Failed to sync KYC case to Admin: ${err?.message}`);
      });
      return {
        message: 'Document evidence was stored and marked pending.',
        kyc: { ...kyc, docNumber: maskedDoc },
      };
    } catch (err: any) {
      this.logger.error('KYC document evidence could not be stored.');
      throw err;
    }
  }

  async submitSelfie(customerId: string, selfieUrl?: string) {
    if (!selfieUrl) {
      throw new BadRequestException('Selfie file or URL is required');
    }
    const kyc = await this.prisma.customerKyc.upsert({
      where: { customerId },
      create: { customerId, selfieUrl, status: 'pending', submittedAt: new Date() },
      update: { selfieUrl },
    });
    this.syncToAdmin(customerId).catch((err) => {
      this.logger.warn(`Failed to sync selfie to Admin: ${err?.message}`);
    });
    return { message: 'Selfie uploaded', kyc: { ...kyc, docNumber: kyc.docNumber ? '****' : null } };
  }

  async submitLiveness(customerId: string, livenessUrl?: string) {
    if (!livenessUrl) {
      throw new BadRequestException('Liveness verification video or file is required');
    }
    await this.prisma.customerKyc.upsert({
      where: { customerId },
      create: { customerId, livenessUrl, status: 'pending', submittedAt: new Date() },
      update: { livenessUrl },
    });

    this.syncToAdmin(customerId).catch(() => {});
    return {
      message: 'Liveness evidence was stored. No automated assessment was performed; synced to Admin verification queue.',
    };
  }

  async resubmit(customerId: string) {
    const kyc = await this.prisma.customerKyc.findUnique({ where: { customerId } });
    if (!kyc) throw new BadRequestException('No KYC record found');

    await this.prisma.customerKyc.update({
      where: { customerId },
      data: { status: 'pending', submittedAt: new Date(), rejectionReason: null },
    });
    await this.prisma.customer.update({
      where: { id: customerId },
      data: { kycStatus: 'pending' },
    });

    this.syncToAdmin(customerId).catch((err) => {
      this.logger.warn(`Failed to sync KYC case to Admin during resubmit: ${err?.message}`);
    });
    return { message: 'KYC resubmitted' };
  }

  async updateVerificationStatus(customerId: string, status: string, reason?: string) {
    const normalizedStatus = status.toLowerCase() === 'approved' ? 'verified' : 'rejected';
    const customer = await this.prisma.customer.findUnique({ where: { id: customerId } });
    if (!customer) {
      throw new NotFoundException(`Customer ${customerId} not found`);
    }

    await this.prisma.customer.update({
      where: { id: customerId },
      data: { kycStatus: normalizedStatus },
    });

    await this.prisma.customerKyc.upsert({
      where: { customerId },
      update: {
        status: normalizedStatus,
        verifiedAt: normalizedStatus === 'verified' ? new Date() : undefined,
        rejectionReason: normalizedStatus === 'rejected' ? (reason || 'Verification rejected') : null,
      },
      create: {
        customerId,
        docType: 'AADHAAR',
        status: normalizedStatus,
        verifiedAt: normalizedStatus === 'verified' ? new Date() : undefined,
        rejectionReason: normalizedStatus === 'rejected' ? (reason || 'Verification rejected') : null,
      },
    });

    this.logger.log(`Customer ${customerId} KYC status updated to ${normalizedStatus} via Admin S2S.`);
    return { success: true, customerId, status: normalizedStatus };
  }

  private async syncToAdmin(customerId: string) {
    const adminUrl = process.env.ADMIN_API_URL;
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!adminUrl || !secret) return;

    try {
      const customer = await this.prisma.customer.findUnique({ where: { id: customerId } });
      const kyc = await this.prisma.customerKyc.findUnique({ where: { customerId } });
      if (!customer || !kyc) return;

      const baseUrl = adminUrl.replace(/\/+$/, '');
      const rawDocType = (kyc.docType || 'AADHAAR').toUpperCase();
      const documentType = rawDocType === 'DRIVING_LICENSE' ? 'DL' : rawDocType;

      await fetch(`${baseUrl}/api/internal/verification/cases/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': secret,
        },
        body: JSON.stringify({
          applicantId: customer.id,
          applicantType: 'CUSTOMER',
          applicantName: customer.name || 'Customer',
          applicantPhone: customer.phone,
          cityName: customer.city || undefined,
          documentType,
          idDocumentUrl: kyc.frontDocUrl || 'pending',
          selfieUrl: kyc.selfieUrl || 'pending',
          status: 'PENDING_MANUAL_REVIEW',
        }),
        signal: AbortSignal.timeout(12000),
      });
      this.logger.log(`Synced KYC case for customer ${customerId} to Admin verification queue.`);
    } catch (err: any) {
      this.logger.warn(`Failed to sync KYC case to Admin: ${err?.message}`);
    }
  }
}
