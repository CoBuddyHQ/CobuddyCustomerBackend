import {
  Controller, Get, Post, Body, Query, UseGuards, UseInterceptors, UploadedFile, UploadedFiles,
  BadRequestException, Param, Res, HttpCode, HttpStatus,
} from '@nestjs/common';
import { FileInterceptor, FileFieldsInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { extname, join } from 'path';
import { existsSync, mkdirSync, unlinkSync } from 'fs';
import { randomUUID } from 'crypto';
import type { Response } from 'express';
import { validateUpload } from '../../common/utils/upload-content.util';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiConsumes } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { KycService } from './kyc.service';
import { SubmitKycDocumentDto, StartDigiLockerDto, CreateLivenessSessionDto, VerifyLivenessDto } from './dto/kyc.dto';

const kycStorage = (folder: string) =>
  diskStorage({
    destination: (_req: any, _file: any, cb: any) => {
      const dir = `./uploads/kyc/${folder}`;
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req: any, file: any, cb: any) => {
      const rawExt = extname(file.originalname || '').toLowerCase();
      const mime = String(file.mimetype || '').trim().toLowerCase();
      const extMap: Record<string, string> = {
        'image/jpeg': '.jpg',
        'image/jpg': '.jpg',
        'image/png': '.png',
        'image/webp': '.webp',
      };
      const ext = ['.jpg', '.jpeg', '.jfif', '.png', '.webp'].includes(rawExt)
        ? rawExt
        : extMap[mime] || rawExt || '.jpg';
      cb(null, `${randomUUID()}${ext}`);
    },
  });

const imageFileFilter = (_req: any, file: any, callback: any) => {
  const mime = String(file.mimetype || '').trim().toLowerCase();
  if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(mime)) {
    callback(new BadRequestException('Only JPEG, PNG, and WebP image files are accepted.'), false);
    return;
  }
  callback(null, true);
};

const livenessFileFilter = (_req: any, file: any, callback: any) => {
  if (!['video/mp4', 'video/quicktime'].includes(file.mimetype)) {
    callback(new BadRequestException('Only MP4 or QuickTime video files are accepted.'), false);
    return;
  }
  callback(null, true);
};

@ApiTags('KYC')
@ApiBearerAuth('customer-jwt')
@UseGuards(JwtAuthGuard)
@Controller('kyc')
export class KycController {
  constructor(private readonly kycService: KycService) {}

  @Get('files/:folder/:filename')
  async getFile(@CurrentCustomer() customer: any, @Param('folder') folder: string,
    @Param('filename') filename: string, @Res() res: Response) {
    await this.kycService.authorizeFile(customer.id, folder, filename);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'attachment');
    res.sendFile(join(process.cwd(), 'uploads', 'kyc', folder, filename));
  }

  @Get('status')
  @ApiOperation({ summary: 'Get KYC verification status' })
  getStatus(@CurrentCustomer() customer: any) {
    return this.kycService.getStatus(customer.id);
  }

  @Post('digilocker/initiate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Create Cashfree DigiLocker V2 Aadhaar consent URL (no raw photo/ID stored)' })
  startDigiLocker(@CurrentCustomer() customer: any, @Body() dto: StartDigiLockerDto) {
    return this.kycService.startDigiLockerAadhaar(customer.id, dto);
  }

  @Get('digilocker/status')
  @ApiOperation({ summary: 'Check DigiLocker AUTHENTICATED status and verify Aadhaar photo_link in memory only' })
  getDigiLockerStatus(
    @CurrentCustomer() customer: any,
    @Query('verificationId') verificationId?: string,
  ) {
    return this.kycService.checkDigiLockerAadhaarStatus(customer.id, verificationId);
  }

  @Post('document')
  @ApiOperation({ summary: 'Submit KYC document metadata and required front/back images' })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileFieldsInterceptor(
      [{ name: 'frontDoc', maxCount: 1 }, { name: 'backDoc', maxCount: 1 }],
      {
        storage: kycStorage('documents'),
        limits: { fileSize: 5 * 1024 * 1024 },
        fileFilter: imageFileFilter,
      },
    ),
  )
  submitDocument(
    @CurrentCustomer() customer: any,
    @Body() dto: SubmitKycDocumentDto,
    @UploadedFiles() files?: { frontDoc?: any[]; backDoc?: any[] },
  ) {
    const front = files?.frontDoc?.[0];
    const back = files?.backDoc?.[0];
    validateUpload(front, true);
    if (back) validateUpload(back, true);
    if (!front) throw new BadRequestException('A real front document image is required.');
    const rawType = (dto.docType || dto.documentType || '').toUpperCase();
    const requiresBack = ['AADHAAR', 'DL', 'DRIVING_LICENSE', 'DRIVING_LICENCE', 'VOTER_ID'].includes(rawType);
    if (requiresBack && !back) {
      if (front.path) {
        try { unlinkSync(front.path); } catch { /* Already cleaned up. */ }
      }
      throw new BadRequestException('A real back document image is required.');
    }
    const frontDocUrl = `/api/v1/kyc/files/documents/${front.filename}`;
    const backDocUrl = back ? `/api/v1/kyc/files/documents/${back.filename}` : undefined;
    void this.kycService.persistKycUploadBytes?.(customer.id, front);
    if (back) void this.kycService.persistKycUploadBytes?.(customer.id, back);
    return this.kycService.submitDocument(customer.id, dto, frontDocUrl, backDocUrl);
  }

  @Post('selfie')
  @ApiOperation({ summary: 'Upload selfie for KYC' })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: kycStorage('selfies'),
      limits: { fileSize: 5 * 1024 * 1024 },
      fileFilter: imageFileFilter,
    }),
  )
  submitSelfie(
    @CurrentCustomer() customer: any,
    @UploadedFile() file: any,
  ) {
    if (!file?.filename) throw new BadRequestException('A real selfie image file is required.');
    validateUpload(file, true);
    const selfieUrl = `/api/v1/kyc/files/selfies/${file.filename}`;
    void this.kycService.persistKycUploadBytes?.(customer.id, file);
    return this.kycService.submitSelfie(customer.id, selfieUrl);
  }

  @Post('liveness')
  @ApiOperation({ summary: 'Submit liveness check video/image' })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: kycStorage('liveness'),
      limits: { fileSize: 50 * 1024 * 1024 },
      fileFilter: livenessFileFilter,
    }),
  )
  submitLiveness(
    @CurrentCustomer() customer: any,
    @UploadedFile() file: any,
  ) {
    if (!file?.filename) throw new BadRequestException('A real liveness video file is required.');
    validateUpload(file);
    const livenessUrl = `/api/v1/kyc/files/liveness/${file.filename}`;
    void this.kycService.persistKycUploadBytes?.(customer.id, file);
    return this.kycService.submitLiveness(customer.id, livenessUrl);
  }

  @Post('liveness/session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Create a server-bound liveness session with cryptographic nonce and randomized challenges' })
  createLivenessSession(@CurrentCustomer() customer: any, @Body() dto: CreateLivenessSessionDto) {
    return this.kycService.createLivenessSession(customer.id, dto.consentAccepted);
  }

  @Post('liveness/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Submit single front-camera selfie bound to session nonce (ignores client liveness flags)' })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: kycStorage('selfies'),
      limits: { fileSize: 5 * 1024 * 1024 },
      fileFilter: imageFileFilter,
    }),
  )
  verifyLivenessSelfie(
    @CurrentCustomer() customer: any,
    @Body() dto: VerifyLivenessDto,
    @UploadedFile() file: any,
  ) {
    if (!file?.filename) {
      throw new BadRequestException('A single front-camera selfie image file is required.');
    }
    validateUpload(file, true);
    const selfieUrl = `/api/v1/kyc/files/selfies/${file.filename}`;
    void this.kycService.persistKycUploadBytes?.(customer.id, file);
    return this.kycService.verifyLivenessSelfie(customer.id, dto.sessionId, dto.nonce, dto.consentAccepted, selfieUrl);
  }

  @Post('resubmit')
  @ApiOperation({ summary: 'Resubmit KYC after rejection' })
  resubmit(@CurrentCustomer() customer: any) {
    return this.kycService.resubmit(customer.id);
  }
}
