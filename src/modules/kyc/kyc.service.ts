import { Injectable, BadRequestException, ConflictException, NotFoundException, ServiceUnavailableException, Logger, Optional } from '@nestjs/common';
import * as crypto from 'crypto';
import { readFileSync, existsSync } from 'fs';
import { basename, join, resolve, sep } from 'path';
import type { Response } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import { SubmitKycDocumentDto, StartDigiLockerDto } from './dto/kyc.dto';
import { CashfreeDigiLockerService } from './cashfree-digilocker.service';
import {
  LivenessSessionService,
  computeVerifiedAgeEligibility,
} from './liveness-session.service';
import { normalizeKycDocType, validateKycDocNumber } from '../../common/utils/field-validation.util';

@Injectable()
export class KycService {
  private readonly logger = new Logger(KycService.name);

  constructor(
    private prisma: PrismaService,
    @Optional() private readonly cashfreeDigiLocker?: CashfreeDigiLockerService,
    @Optional() private readonly livenessSessions?: LivenessSessionService,
  ) {}

  private isMissingDigilockerColumnError(err: any): boolean {
    return (
      err?.code === 'P2022' ||
      /digilockermeta|does not exist/i.test(String(err?.message || ''))
    );
  }

  private async findCustomerKycCompat(customerId: string): Promise<any> {
    if (!this.prisma.customerKyc?.findUnique) return null;
    try {
      return await this.prisma.customerKyc.findUnique({ where: { customerId } });
    } catch (err: any) {
      if (!this.isMissingDigilockerColumnError(err)) throw err;
      return this.prisma.customerKyc.findUnique({
        where: { customerId },
        select: {
          id: true,
          customerId: true,
          docType: true,
          docNumber: true,
          legalName: true,
          frontDocUrl: true,
          backDocUrl: true,
          selfieUrl: true,
          livenessUrl: true,
          status: true,
          rejectionReason: true,
          verifiedAt: true,
          submittedAt: true,
          createdAt: true,
          updatedAt: true,
        },
      });
    }
  }

  async authorizeFile(customerId: string, folder: string, filename: string) {
    if (!['documents', 'selfies', 'liveness'].includes(folder) ||
      !/^[a-f0-9-]{36}\.(jpe?g|jfif|png|webp|mp4|mov)$/i.test(filename)) {
      throw new NotFoundException('Document not found');
    }
    const record = await this.findCustomerKycCompat(customerId);
    const urls = record ? [record.frontDocUrl, record.backDocUrl, record.selfieUrl, record.livenessUrl] : [];
    if (!urls.includes(`/api/v1/kyc/files/${folder}/${filename}`) &&
      !urls.includes(`/uploads/kyc/${folder}/${filename}`)) throw new NotFoundException('Document not found');
  }

  async getStatus(customerId: string) {
    const kyc = await this.findCustomerKycCompat(customerId);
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
          docNumber: kyc.docNumber
            ? kyc.docNumber.length > 4
              ? `****${kyc.docNumber.slice(-4)}`
              : '****'
            : null,
        }
      : null;

    return {
      status,
      currentStep,
      documentSubmitted,
      selfieSubmitted,
      livenessSubmitted,
      digilocker: (kyc as any)?.digilockerMeta ?? null,
      kyc: maskedKyc,
    };
  }

  async startDigiLockerAadhaar(customerId: string, dto: StartDigiLockerDto) {
    if (!dto?.consentAccepted) {
      throw new BadRequestException('Explicit consent is required before starting DigiLocker verification.');
    }
    if (!this.cashfreeDigiLocker) {
      throw new ServiceUnavailableException(
        'Cashfree DigiLocker is not configured on this server. No verification was started.',
      );
    }

    const rawDocType = String(dto.documentType || 'AADHAAR').toUpperCase();
    const docType = rawDocType === 'DRIVING_LICENCE' || rawDocType === 'DL'
      ? 'DRIVING_LICENSE'
      : (rawDocType as 'AADHAAR' | 'PAN' | 'DRIVING_LICENSE');

    const existing = await this.findCustomerKycCompat(customerId);
    const existingDl = (existing as any)?.digilockerMeta;
    const existingDlType = existingDl?.documentType === 'DRIVING_LICENCE' || existingDl?.documentType === 'DL'
      ? 'DRIVING_LICENSE'
      : existingDl?.documentType;
    if (
      existingDl?.status === 'VERIFIED' &&
      (existingDl?.documentFetched === true || existingDl?.photoFetched === true) &&
      existingDl?.environment === 'production' &&
      (!existingDlType || existingDlType === docType)
    ) {
      return {
        provider: existingDl.provider,
        environment: existingDl.environment,
        isSandbox: false,
        documentType: existingDl.documentType || docType,
        verificationId: existingDl.verificationId,
        referenceId: existingDl.referenceId ?? null,
        url: null,
        status: 'VERIFIED',
        alreadyVerified: true,
        verified: true,
        sandboxVerified: false,
        documentFetched: true,
        photoFetched: Boolean(existingDl.photoFetched),
        photoByteLength: existingDl.photoByteLength ?? null,
        message: 'Identity is already verified via DigiLocker.',
      };
    }

    const shortId = customerId.replace(/[^a-zA-Z0-9]/g, '').slice(-8) || 'cus';
    const verificationId = `cb_cus_${shortId}_${crypto.randomBytes(6).toString('hex')}`;
    const configuredRedirect = process.env.CASHFREE_DIGILOCKER_REDIRECT_URL?.trim();
    const publicApiBase = process.env.PUBLIC_API_URL?.trim().replace(/\/+$/, '');
    const redirectUrl =
      configuredRedirect && !/^https:\/\/www\.cashfree\.com\/?$/i.test(configuredRedirect)
        ? configuredRedirect
        : publicApiBase
          ? `${publicApiBase}/api/v1/kyc/digilocker/return`
          : configuredRedirect || 'https://www.cashfree.com';

    const created = await this.cashfreeDigiLocker.createDigiLockerUrl(verificationId, redirectUrl, docType);
    const meta = {
      provider: created.provider,
      environment: created.environment,
      isSandbox: created.isSandbox,
      verificationId: created.verificationId,
      referenceId: created.referenceId,
      documentType: docType,
      status: created.status,
      documentFetched: false,
      photoFetched: false,
      photoByteLength: null,
      initiatedAt: new Date().toISOString(),
      authenticatedAt: null,
      verifiedAt: null,
    };

    const prismaDocType = docType === 'DRIVING_LICENSE' ? 'DL' : docType;
    await this.prisma.customerKyc.upsert({
      where: { customerId },
      create: { customerId, docType: prismaDocType, digilockerMeta: meta } as any,
      update: { digilockerMeta: meta } as any,
    });

    return {
      ...created,
      verified: false,
      sandboxVerified: false,
      documentFetched: false,
      photoFetched: false,
      photoByteLength: null,
    };
  }

  async checkDigiLockerAadhaarStatus(customerId: string, requestedVerificationId?: string) {
    const existing = await this.findCustomerKycCompat(customerId);
    const stored = (existing as any)?.digilockerMeta;
    if (!stored?.verificationId) {
      return {
        provider: 'cashfree_digilocker',
        environment: null,
        isSandbox: false,
        verificationId: null,
        referenceId: null,
        status: 'NOT_STARTED',
        verified: false,
        sandboxVerified: false,
        photoFetched: false,
        photoByteLength: null,
        message: 'DigiLocker verification has not been started yet.',
      };
    }

    const reqId = requestedVerificationId?.trim();
    if (reqId && reqId !== stored.verificationId) {
      throw new BadRequestException('Verification session does not belong to this account.');
    }

    const storedDocType: 'AADHAAR' | 'PAN' | 'DRIVING_LICENSE' =
      stored.documentType === 'PAN'
        ? 'PAN'
        : stored.documentType === 'DRIVING_LICENSE' || stored.documentType === 'DRIVING_LICENCE'
          ? 'DRIVING_LICENSE'
          : 'AADHAAR';

    if (
      (stored.status === 'VERIFIED' || stored.status === 'VERIFIED_SANDBOX') &&
      (stored.documentFetched === true || stored.photoFetched === true)
    ) {
      const isSandbox = stored.environment === 'sandbox';
      return {
        provider: stored.provider || 'cashfree_digilocker',
        environment: stored.environment,
        isSandbox,
        documentType: storedDocType,
        verificationId: stored.verificationId,
        referenceId: stored.referenceId ?? null,
        status: stored.status,
        verified: !isSandbox,
        sandboxVerified: isSandbox,
        documentFetched: true,
        photoFetched: Boolean(stored.photoFetched),
        photoByteLength: stored.photoByteLength ?? null,
        authenticatedAt: stored.authenticatedAt ?? null,
        verifiedAt: stored.verifiedAt ?? null,
        message: isSandbox
          ? `Your ${storedDocType} was verified via DigiLocker in test mode. Test verification does not approve live KYC.`
          : `Your ${storedDocType} has been securely verified via DigiLocker.`,
      };
    }

    if (!this.cashfreeDigiLocker) {
      throw new ServiceUnavailableException(
        'Cashfree DigiLocker is not configured on this server.',
      );
    }

    const dlStatus = await this.cashfreeDigiLocker.getDigiLockerStatus(stored.verificationId);
    if (dlStatus.status !== 'AUTHENTICATED') {
      const nextMeta = {
        ...stored,
        referenceId: dlStatus.referenceId ?? stored.referenceId ?? null,
        status: dlStatus.status,
        environment: dlStatus.environment,
        isSandbox: dlStatus.isSandbox,
      };
      await this.prisma.customerKyc.upsert({
        where: { customerId },
        create: { customerId, docType: storedDocType === 'DRIVING_LICENSE' ? 'DL' : storedDocType, digilockerMeta: nextMeta } as any,
        update: { digilockerMeta: nextMeta } as any,
      });
      return {
        provider: dlStatus.provider,
        environment: dlStatus.environment,
        isSandbox: dlStatus.isSandbox,
        verificationId: dlStatus.verificationId,
        referenceId: nextMeta.referenceId,
        status: dlStatus.status,
        verified: false,
        sandboxVerified: false,
        photoFetched: false,
        photoByteLength: null,
        message:
          dlStatus.status === 'PENDING'
            ? 'Waiting for Aadhaar OTP and consent completion on DigiLocker.'
            : `DigiLocker status: ${dlStatus.status}. Please retry if incomplete.`,
      };
    }

    const authenticatedAt = stored.authenticatedAt || new Date().toISOString();
    const photoMeta = await this.cashfreeDigiLocker.fetchDigiLockerAadhaarPhotoMeta(
      stored.verificationId,
      storedDocType,
    );
    const docOk =
      storedDocType === 'AADHAAR' ? photoMeta.photoFetched : photoMeta.documentFetched;
    if (!docOk) {
      const missingStatus = storedDocType === 'AADHAAR' ? 'PHOTO_MISSING' : 'DOCUMENT_MISSING';
      const missingMeta = {
        ...stored,
        referenceId: dlStatus.referenceId ?? stored.referenceId ?? null,
        documentType: storedDocType,
        status: missingStatus,
        environment: dlStatus.environment,
        isSandbox: dlStatus.isSandbox,
        documentFetched: false,
        photoFetched: false,
        photoByteLength: null,
        authenticatedAt,
      };
      await this.prisma.customerKyc.upsert({
        where: { customerId },
        create: { customerId, docType: storedDocType === 'DRIVING_LICENSE' ? 'DL' : storedDocType, digilockerMeta: missingMeta } as any,
        update: { digilockerMeta: missingMeta } as any,
      });
      return {
        provider: dlStatus.provider,
        environment: dlStatus.environment,
        isSandbox: dlStatus.isSandbox,
        documentType: storedDocType,
        verificationId: dlStatus.verificationId,
        referenceId: missingMeta.referenceId,
        status: missingStatus,
        verified: false,
        sandboxVerified: false,
        documentFetched: false,
        photoFetched: false,
        photoByteLength: null,
        authenticatedAt,
        message:
          storedDocType === 'AADHAAR'
            ? 'DigiLocker authenticated, but Aadhaar photo was not returned. Verification was not marked complete.'
            : `DigiLocker authenticated, but ${storedDocType} document details were not returned. Please retry.`,
      };
    }

    const verifiedAt = new Date().toISOString();
    const isSandbox = dlStatus.environment === 'sandbox';
    const nextStatus = isSandbox ? 'VERIFIED_SANDBOX' : 'VERIFIED';
    const prismaDocType = storedDocType === 'DRIVING_LICENSE' ? 'DL' : storedDocType;
    const doneMeta = {
      ...stored,
      referenceId: dlStatus.referenceId ?? stored.referenceId ?? null,
      documentType: storedDocType,
      status: nextStatus,
      environment: dlStatus.environment,
      isSandbox,
      documentFetched: true,
      photoFetched: photoMeta.photoFetched,
      photoByteLength: photoMeta.photoByteLength,
      authenticatedAt,
      verifiedAt,
    };

    // Sandbox verification NEVER sets production Customer.kycStatus = 'verified'.
    await this.prisma.customerKyc.upsert({
      where: { customerId },
      create: {
        customerId,
        docType: prismaDocType,
        digilockerMeta: doneMeta,
        ...(!isSandbox ? { status: 'verified', verifiedAt: new Date() } : {}),
      } as any,
      update: {
        digilockerMeta: doneMeta,
        ...(!isSandbox ? { docType: prismaDocType, status: 'verified', verifiedAt: new Date() } : {}),
      } as any,
    });
    if (!isSandbox) {
      await this.prisma.customer.update({
        where: { id: customerId },
        data: { kycStatus: 'verified' },
      });
    }
    // Keep Admin review queue synced with DigiLocker verification evidence (sandbox clearly flagged).
    await this.syncToAdmin(customerId).catch(() => false);

    return {
      provider: dlStatus.provider,
      environment: dlStatus.environment,
      isSandbox,
      documentType: storedDocType,
      verificationId: dlStatus.verificationId,
      referenceId: doneMeta.referenceId,
      status: nextStatus,
      verified: !isSandbox,
      sandboxVerified: isSandbox,
      documentFetched: true,
      photoFetched: photoMeta.photoFetched,
      photoByteLength: photoMeta.photoByteLength,
      authenticatedAt,
      verifiedAt,
      message: isSandbox
        ? `Your ${storedDocType} was verified via DigiLocker in test mode. Test verification does not approve live KYC.`
        : `Your ${storedDocType} has been securely verified via DigiLocker.`,
    };
  }

  async submitDocument(
    customerId: string,
    dto: SubmitKycDocumentDto,
    frontDocUrl?: string,
    backDocUrl?: string,
  ) {
    try {
      const existingCustomer = await this.prisma.customer?.findUnique?.({
        where: { id: customerId },
        select: { kycStatus: true },
      });
      if (existingCustomer?.kycStatus === 'verified') {
        throw new ConflictException('Identity is already verified and cannot be overwritten.');
      }

      const primaryType = normalizeKycDocType(dto.docType);
      const aliasType = normalizeKycDocType(dto.documentType);
      if (dto.docType && dto.documentType && primaryType !== aliasType) {
        throw new BadRequestException('Conflicting document types supplied.');
      }
      const docType = primaryType || aliasType;
      if (!docType) {
        throw new BadRequestException('Select a valid identity document type.');
      }

      const rawNumPrimary = (dto.docNumber || '').trim();
      const rawNumAlias = (dto.documentNumber || '').trim();
      if (
        rawNumPrimary &&
        rawNumAlias &&
        rawNumPrimary.replace(/[\s-]/g, '').toUpperCase() !== rawNumAlias.replace(/[\s-]/g, '').toUpperCase()
      ) {
        throw new BadRequestException('Conflicting document numbers supplied.');
      }
      const rawDocNum = rawNumPrimary || rawNumAlias;
      const validatedDoc = validateKycDocNumber(docType, rawDocNum);
      if (validatedDoc.error) {
        throw new BadRequestException(validatedDoc.error);
      }
      const docNumber = validatedDoc.normalized;
      const legalName = (dto.legalName || '').trim();
      if (legalName.length < 2 || legalName.length > 100) {
        throw new BadRequestException('Enter your full legal name (2–100 characters) as shown on the ID.');
      }

      const finalFront = frontDocUrl;
      if (!finalFront) {
        throw new BadRequestException('Front document image or file is required');
      }
      const finalBack = backDocUrl || null;

      // Mask PII in logs: show only doc type + last-4 of docNumber
      const maskedDoc = docNumber.length > 4 ? `****${docNumber.slice(-4)}` : '****';
      this.logger.log(`KYC document evidence received for customer ${customerId} (type ${docType}, number ${maskedDoc}).`);

      // Upsert KYC record (store masked last-4 ONLY — never persist raw Aadhaar/ID numbers)
      const kyc = await this.prisma.customerKyc.upsert({
        where: { customerId },
        create: {
          customerId,
          docType: docType as any,
          docNumber: maskedDoc,
          legalName,
          frontDocUrl: finalFront,
          backDocUrl: finalBack,
          status: 'pending',
          submittedAt: new Date(),
        },
        update: {
          docType: docType as any,
          docNumber: maskedDoc,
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
      const adminSynced = await this.syncToAdmin(customerId);
      return {
        message: adminSynced
          ? 'Document evidence was stored and sent to Admin for review.'
          : 'Document evidence was stored and marked pending (Admin sync pending retry).',
        adminSynced,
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
    const adminSynced = await this.syncToAdmin(customerId);
    if (!adminSynced) {
      this.logger.warn(`Customer ${customerId} selfie saved, but Admin review queue sync did not confirm.`);
    }
    return { message: 'Selfie uploaded', adminSynced, kyc: { ...kyc, docNumber: kyc.docNumber ? '****' : null } };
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

  createLivenessSession(customerId: string, consentAccepted: boolean) {
    const svc = this.livenessSessions ?? new LivenessSessionService();
    return svc.createSession(customerId, consentAccepted);
  }

  async verifyLivenessSelfie(
    customerId: string,
    sessionId: string,
    nonce: string,
    consentAccepted: boolean,
    selfieUrl: string,
  ) {
    if (consentAccepted !== true) {
      throw new BadRequestException(
        'Explicit biometric capture consent is required.',
      );
    }
    const svc = this.livenessSessions ?? new LivenessSessionService();
    const session = svc.consumeSession(customerId, sessionId, nonce);

    // Fetch DOB from verified KYC/Customer profile ONLY — never estimate age visually.
    const customer = await this.prisma.customer
      ?.findUnique?.({
        where: { id: customerId },
        select: { dob: true, kycStatus: true },
      })
      .catch(() => null);
    const ageCheck = computeVerifiedAgeEligibility(
      customer?.dob ?? null,
    );

    const kyc = await this.prisma.customerKyc.upsert({
      where: { customerId },
      create: { customerId, selfieUrl, status: 'pending', submittedAt: new Date() },
      update: { selfieUrl },
    });

    const faceServiceUrl = process.env.FACE_MATCH_SERVICE_URL?.trim();
    let livenessStatus: 'verified' | 'retake_required' | 'manual_review_required' =
      'manual_review_required';
    let isLive: boolean | null = null;
    let message =
      'Selfie received and bound to this verification session. No automated anti-spoofing provider is configured, so it is queued for manual review.';
    let provider = 'manual_review';
    let effectiveSandbox = session.isSandbox;

    if (faceServiceUrl) {
      try {
        const apiKey = process.env.FACE_MATCH_API_KEY?.trim();
        const res = await fetch(`${faceServiceUrl.replace(/\/+$/, '')}/v1/liveness-and-enroll`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify({
            imageUrl: selfieUrl,
            nonceBound: true,
            livenessThreshold: Number(process.env.FACE_LIVENESS_THRESHOLD) || 0.75,
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) {
          const data: any = await res.json();
          provider = process.env.LIVENESS_PROVIDER?.trim() || 'face_service';
          const score =
            typeof data?.livenessScore === 'number' ? data.livenessScore : null;
          const threshold = Number(process.env.FACE_LIVENESS_THRESHOLD) || 0.75;
          if (data?.singleFace === false) {
            livenessStatus = 'retake_required';
            isLive = false;
            message = 'Please ensure exactly one face is clearly visible in the frame.';
          } else if (data?.isLive === false || (score !== null && score < threshold)) {
            livenessStatus = 'retake_required';
            isLive = false;
            message = 'Anti-spoofing check failed. Retake in good light without a screen or printed photo.';
          } else if (data?.isLive === true && data?.singleFace === true && !session.isSandbox) {
            livenessStatus = 'verified';
            isLive = true;
            message = 'Live selfie verified by anti-spoofing provider.';
          } else {
            livenessStatus = 'manual_review_required';
            isLive = data?.isLive === true ? true : null;
            message = session.isSandbox
              ? 'Sandbox liveness check completed (not valid for production approval). Queued for review.'
              : 'Liveness result requires manual review.';
          }
        }
      } catch {
        this.logger.warn('Customer liveness provider request failed; queued for manual review.');
      }
    } else if (this.cashfreeDigiLocker?.hasConfig?.()) {
      const safeFile = basename(selfieUrl);
      const localPath = join(process.cwd(), 'uploads', 'kyc', 'selfies', safeFile);
      if (/^[a-f0-9-]{36}\.(jpe?g|jfif|png|webp)$/i.test(safeFile) && existsSync(localPath)) {
        const imageBytes = readFileSync(localPath);
        const cfRes = await this.cashfreeDigiLocker.verifyFaceLiveness(
          `cb_lv_${session.sessionId.replace(/-/g, '').slice(0, 24)}`,
          imageBytes,
          safeFile.endsWith('.png') ? 'image/png' : safeFile.endsWith('.webp') ? 'image/webp' : 'image/jpeg',
          safeFile,
        );
        provider = cfRes.provider;
        isLive = cfRes.isLive;
        effectiveSandbox = session.isSandbox || cfRes.isSandbox;
        livenessStatus =
          cfRes.status === 'verified' && effectiveSandbox
            ? 'manual_review_required'
            : cfRes.status;
        message = cfRes.message;
      }
    }

    const adminSynced = await this.syncToAdmin(customerId).catch(() => false);
    return {
      success: true,
      sessionId: session.sessionId,
      selfieReceived: true,
      status: livenessStatus,
      isLive,
      isSandbox: effectiveSandbox,
      sandboxResultOnly: effectiveSandbox,
      kycApproved: false,
      provider,
      challengesIssued: session.challenges,
      ageCheck,
      adminSynced,
      kycStatus: kyc.status,
      message,
    };
  }

  async resubmit(customerId: string) {
    const existingCustomer = await this.prisma.customer?.findUnique?.({
      where: { id: customerId },
      select: { kycStatus: true },
    });
    if (existingCustomer?.kycStatus === 'verified') {
      throw new ConflictException('Identity is already verified and does not need resubmission.');
    }
    const kyc = await this.findCustomerKycCompat(customerId);
    if (!kyc) throw new BadRequestException('No KYC record found');

    await this.prisma.customerKyc.update({
      where: { customerId },
      data: { status: 'pending', submittedAt: new Date(), rejectionReason: null },
    });
    await this.prisma.customer.update({
      where: { id: customerId },
      data: { kycStatus: 'pending' },
    });

    const adminSynced = await this.syncToAdmin(customerId);
    if (!adminSynced) {
      this.logger.warn(`Customer ${customerId} KYC resubmitted, but Admin review queue sync did not confirm.`);
    }
    return { message: 'KYC resubmitted', adminSynced };
  }

  async updateVerificationStatus(customerId: string, status: string, reason?: string) {
    const raw = String(status || '').trim().toLowerCase();
    const isApproved = raw === 'approved';
    const isResubmission = ['resubmit_required', 'request_resubmission', 'resubmission_required'].includes(raw);
    const normalizedStatus = isApproved ? 'verified' : 'rejected';
    const finalReason = isApproved
      ? null
      : isResubmission
        ? `[RESUBMISSION_REQUIRED] ${(reason || 'Please upload clear verification documents and try again.').replace(/^\[RESUBMISSION_REQUIRED\]\s*/i, '')}`
        : (reason || 'Verification rejected');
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
        verifiedAt: isApproved ? new Date() : undefined,
        rejectionReason: finalReason,
      },
      create: {
        customerId,
        docType: 'AADHAAR',
        status: normalizedStatus,
        verifiedAt: isApproved ? new Date() : undefined,
        rejectionReason: finalReason,
      },
    });

    this.logger.log(`Customer ${customerId} KYC status updated to ${isResubmission ? 'resubmit_required' : normalizedStatus} via Admin S2S.`);
    return {
      success: true,
      customerId,
      status: isResubmission ? 'resubmit_required' : normalizedStatus,
    };
  }

  private maskPhone(phone?: string | null): string | null {
    const clean = String(phone || '').trim();
    if (!clean) return null;
    const digits = clean.replace(/\D/g, '');
    if (digits.length < 4) return '••••';
    return `••••••${digits.slice(-4)}`;
  }

  private maskStoredDocNumber(docNumber?: string | null): string | null {
    const clean = String(docNumber || '').trim();
    if (!clean) return null;
    const compact = clean.replace(/[\s-]/g, '');
    if (compact.startsWith('****')) return compact;
    return compact.length > 4 ? `****${compact.slice(-4)}` : '****';
  }

  async persistKycUploadBytes(customerId: string, file: any): Promise<void> {
    if (!customerId || !file?.filename || !file?.path || !this.prisma?.customerUpload?.create) return;
    try {
      const data = readFileSync(file.path);
      await this.prisma.customerUpload.create({
        data: {
          customerId,
          filename: file.filename,
          originalName: String(file.originalname || file.filename).slice(0, 200),
          mimeType: String(file.mimetype || 'application/octet-stream'),
          size: Number(file.size || data.length),
          data,
          isPrivate: true,
        },
      });
    } catch {
      this.logger.warn(`Could not persist DB BYTEA backup for KYC upload ${file.filename}`);
    }
  }

  private parseKycSlotUrl(url?: string | null): { folder: string; filename: string } | null {
    const clean = String(url || '').trim();
    const match = clean.match(/\/kyc\/files\/(documents|selfies|liveness)\/([^/?#]+)$/);
    if (!match) return null;
    return { folder: match[1], filename: basename(match[2]) };
  }

  async getReviewEvidence(customerId: string) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
    });
    if (!customer) {
      throw new NotFoundException(`Customer ${customerId} not found`);
    }
    const kyc = await this.findCustomerKycCompat(customerId);
    const profileChanges = this.prisma.customerProfileChangeRequest?.findMany
      ? await this.prisma.customerProfileChangeRequest
          .findMany({
            where: { applicantType: 'CUSTOMER', applicantId: customerId },
            orderBy: { createdAt: 'desc' },
            take: 10,
          })
          .catch(() => [])
      : [];
    const dl = kyc?.digilockerMeta && typeof kyc.digilockerMeta === 'object' ? (kyc.digilockerMeta as any) : null;
    const isSandbox = Boolean(dl?.isSandbox || String(dl?.environment || '').toLowerCase() === 'sandbox');
    const ageVal =
      typeof customer.age === 'number' && Number.isFinite(customer.age)
        ? customer.age
        : customer.dob
          ? computeVerifiedAgeEligibility(String(customer.dob)).ageYears
          : null;

    return {
      applicantType: 'CUSTOMER',
      identity: {
        id: customer.id,
        name: customer.name || null,
        maskedPhone: this.maskPhone(customer.phone),
        city: customer.city || null,
        dob: customer.dob || null,
        age: ageVal,
        is18Plus: ageVal !== null ? ageVal >= 18 : null,
        gender: customer.gender || null,
        accountStatus: customer.accountStatus,
        onboardingStep: customer.onboardingStep || null,
        isOnboardingComplete: Boolean(customer.isOnboardingComplete),
        createdAt: customer.createdAt,
        updatedAt: customer.updatedAt,
      },
      profile: {
        photoUrl: customer.photoUrl || null,
        bio: customer.bio || null,
        interests: Array.isArray((customer as any).interests) ? (customer as any).interests : [],
        spokenLanguages: Array.isArray((customer as any).spokenLanguages)
          ? (customer as any).spokenLanguages
          : [],
      },
      kyc: {
        status: kyc?.status || customer.kycStatus || 'unverified',
        docType: kyc?.docType || null,
        maskedDocNumber: this.maskStoredDocNumber(kyc?.docNumber),
        legalName: kyc?.legalName || null,
        provider: dl?.provider || (kyc?.frontDocUrl ? 'MANUAL_UPLOAD' : null),
        environment: dl?.environment || null,
        isSandbox,
        verificationId: dl?.verificationId || null,
        referenceId: dl?.referenceId || null,
        documentFetched: Boolean(dl?.documentFetched),
        photoFetched: Boolean(dl?.photoFetched),
        submittedAt: kyc?.submittedAt || null,
        verifiedAt: kyc?.verifiedAt || null,
        rejectionReason: kyc?.rejectionReason || null,
        hasFrontDoc: Boolean(this.parseKycSlotUrl(kyc?.frontDocUrl)),
        hasBackDoc: Boolean(this.parseKycSlotUrl(kyc?.backDocUrl)),
        hasSelfie: Boolean(this.parseKycSlotUrl(kyc?.selfieUrl)),
        hasLiveness: Boolean(this.parseKycSlotUrl(kyc?.livenessUrl)),
        mediaSlots: {
          front: this.parseKycSlotUrl(kyc?.frontDocUrl) ? 'front' : null,
          back: this.parseKycSlotUrl(kyc?.backDocUrl) ? 'back' : null,
          selfie: this.parseKycSlotUrl(kyc?.selfieUrl) ? 'selfie' : null,
          liveness: this.parseKycSlotUrl(kyc?.livenessUrl) ? 'liveness' : null,
        },
        livenessSummary: null,
      },
      location: {
        declaredCity: customer.city || null,
        locationAddress: customer.locationAddress || null,
        locationPermissionGranted: Boolean(customer.locationPermissionGranted),
        source:
          customer.locationPermissionGranted &&
          customer.latitude !== null &&
          customer.latitude !== undefined &&
          customer.longitude !== null &&
          customer.longitude !== undefined
            ? 'gps_profile'
            : customer.city
              ? 'declared'
              : 'unavailable',
        latitude:
          customer.locationPermissionGranted && customer.latitude !== null && customer.latitude !== undefined
            ? Number(Number(customer.latitude).toFixed(3))
            : null,
        longitude:
          customer.locationPermissionGranted && customer.longitude !== null && customer.longitude !== undefined
            ? Number(Number(customer.longitude).toFixed(3))
            : null,
        updatedAt: customer.updatedAt,
      },
      profileChangeRequests: (profileChanges || []).map((p: any) => ({
        id: p.id,
        status: p.status,
        requestedFields: p.requestedFields,
        previousSnapshot: p.previousSnapshot,
        reason: p.reason || null,
        reviewNotes: p.reviewNotes || null,
        reviewedByName: p.reviewedByName || null,
        faceMatchStatus: p.faceMatchStatus || null,
        createdAt: p.createdAt,
        decidedAt: p.decidedAt || null,
      })),
    };
  }

  async streamPrivateKycMedia(customerId: string, slot: string, res: Response) {
    const kyc = await this.findCustomerKycCompat(customerId);
    if (!kyc) throw new NotFoundException('KYC evidence not found');
    const urlBySlot: Record<string, string | null | undefined> = {
      front: kyc.frontDocUrl,
      back: kyc.backDocUrl,
      selfie: kyc.selfieUrl,
      liveness: kyc.livenessUrl,
    };
    const parsed = this.parseKycSlotUrl(urlBySlot[slot]);
    if (!parsed) throw new NotFoundException('Requested KYC media slot is not available');

    const root = resolve(process.cwd(), 'uploads', 'kyc', parsed.folder);
    const fullPath = resolve(root, parsed.filename);
    if (!fullPath.startsWith(root + sep)) throw new NotFoundException('Invalid media path');

    const ext = parsed.filename.split('.').pop()?.toLowerCase() || '';
    const mimeMap: Record<string, string> = {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      jfif: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp',
      mp4: 'video/mp4',
      mov: 'video/quicktime',
    };

    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'inline');

    if (existsSync(fullPath)) {
      res.setHeader('Content-Type', mimeMap[ext] || 'application/octet-stream');
      res.sendFile(fullPath);
      return;
    }

    const dbBackup = await this.prisma.customerUpload
      ?.findFirst?.({
        where: { filename: parsed.filename, isPrivate: true },
        select: { data: true, mimeType: true },
      })
      .catch(() => null);
    if (dbBackup?.data) {
      res.setHeader('Content-Type', dbBackup.mimeType || mimeMap[ext] || 'application/octet-stream');
      res.send(Buffer.from(dbBackup.data));
      return;
    }

    throw new NotFoundException('KYC media file is no longer available');
  }

  private async syncToAdmin(customerId: string): Promise<boolean> {
    const adminUrl = process.env.ADMIN_API_URL;
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!adminUrl || !secret) return false;

    try {
      const customer = await this.prisma.customer.findUnique({ where: { id: customerId } });
      const kyc = await this.findCustomerKycCompat(customerId);
      if (!customer || !kyc) return false;

      const baseUrl = adminUrl.replace(/\/+$/, '');
      const rawDocType = (kyc.docType || 'AADHAAR').toUpperCase();
      const documentType = rawDocType === 'DRIVING_LICENSE' ? 'DL' : rawDocType;
      const dl = kyc?.digilockerMeta && typeof kyc.digilockerMeta === 'object' ? (kyc.digilockerMeta as any) : null;
      const isSandbox = Boolean(dl?.isSandbox || String(dl?.environment || '').toLowerCase() === 'sandbox');

      const res = await fetch(`${baseUrl}/api/internal/verification/cases/sync`, {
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
          backDocUrl: kyc.backDocUrl || undefined,
          selfieUrl: kyc.selfieUrl || 'pending',
          livenessUrl: kyc.livenessUrl || undefined,
          legalName: kyc.legalName || undefined,
          maskedDocNumber: this.maskStoredDocNumber(kyc.docNumber) || undefined,
          provider: dl?.provider || (kyc.frontDocUrl ? 'MANUAL_UPLOAD' : undefined),
          isSandbox,
          verificationReference: dl?.referenceId || dl?.verificationId || undefined,
          status:
            kyc.status === 'verified' && !isSandbox
              ? 'AUTO_APPROVED'
              : 'PENDING_MANUAL_REVIEW',
        }),
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        this.logger.warn(`Admin KYC case sync returned HTTP ${res.status} for customer ${customerId}.`);
        return false;
      }
      this.logger.log(`Synced KYC case for customer ${customerId} to Admin verification queue.`);
      return true;
    } catch (err: any) {
      this.logger.warn(`Failed to sync KYC case to Admin: ${err?.message}`);
      return false;
    }
  }
}
