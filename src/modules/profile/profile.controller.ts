import {
  Controller,
  Get,
  Patch,
  Post,
  Delete,
  Body,
  Query,
  Req,
  Optional,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { extname } from 'path';
import { existsSync, mkdirSync } from 'fs';
import { randomUUID } from 'crypto';
import { validateUpload } from '../../common/utils/upload-content.util';
import { resolveRequestId } from '../../common/utils/request-id.util';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiConsumes } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { ProfileService } from './profile.service';
import { ProfileChangeRequestService } from './profile-change-request.service';
import { CreateProfileChangeRequestDto } from './dto/profile-change-request.dto';
import { UploadsService } from '../uploads/uploads.service';
import {
  UpdateProfileDto,
  CompleteOnboardingDto,
  SubmitLegalConsentDto,
  UpdateLocationDto,
  UpdateInterestsDto,
} from './dto/profile.dto';

function buildProfileMediaOrigin(req: any): string {
  const configuredBase = (process.env.PUBLIC_MEDIA_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configuredBase) return configuredBase;

  const forwardedHost = req?.headers?.['x-forwarded-host'];
  const rawHost =
    typeof forwardedHost === 'string' && forwardedHost.trim()
      ? forwardedHost.split(',')[0].trim()
      : req?.get?.('host') || '';
  if (!rawHost) return '';

  const isLocalHost =
    /^(localhost|127\.0\.0\.1|10\.0\.2\.2)(:\d+)?$/i.test(rawHost) ||
    /^(\d{1,3}\.){3}\d{1,3}(:\d+)?$/.test(rawHost);
  const protoHeader = req?.headers?.['x-forwarded-proto'];
  const rawProto =
    typeof protoHeader === 'string' && protoHeader.trim()
      ? protoHeader.split(',')[0].trim().toLowerCase()
      : (req?.protocol || 'https').toLowerCase();
  const proto = isLocalHost ? rawProto : 'https';
  return `${proto}://${rawHost}`;
}

@ApiTags('Profile')
@ApiBearerAuth('customer-jwt')
@UseGuards(JwtAuthGuard)
@Controller('profile')
export class ProfileController {
  constructor(
    private readonly profileService: ProfileService,
    private readonly changeRequests: ProfileChangeRequestService,
    @Optional() private readonly uploadsService?: UploadsService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Get my profile' })
  getProfile(@CurrentCustomer() customer: any) {
    return this.profileService.getProfile(customer.id);
  }

  @Patch()
  @ApiOperation({ summary: 'Update my profile' })
  updateProfile(@CurrentCustomer() customer: any, @Body() dto: UpdateProfileDto) {
    return this.profileService.updateProfile(customer.id, dto);
  }

  @Get('legal-consent')
  @ApiOperation({ summary: 'Get persisted Customer legal & safety consent status' })
  getLegalConsentStatus(@CurrentCustomer() customer: any) {
    return this.profileService.getLegalConsentStatus(customer.id);
  }

  @Get('consent')
  @ApiOperation({ summary: 'Get persisted Customer legal & safety consent status (alias)' })
  getConsentStatus(@CurrentCustomer() customer: any) {
    return this.profileService.getLegalConsentStatus(customer.id);
  }

  @Post('legal-consent')
  @ApiOperation({ summary: 'Submit Safety Agreement & Legal Consent' })
  submitLegalConsent(
    @CurrentCustomer() customer: any,
    @Body() dto: SubmitLegalConsentDto,
    @Req() req: any,
  ) {
    return this.profileService.submitLegalConsent(customer.id, dto, {
      ipAddress: req?.ip || req?.headers?.['x-forwarded-for'],
      userAgent: req?.headers?.['user-agent'],
      requestId: resolveRequestId(req),
    });
  }

  @Post('consent')
  @ApiOperation({ summary: 'Submit Safety Agreement & Legal Consent (alias)' })
  submitConsent(
    @CurrentCustomer() customer: any,
    @Body() dto: SubmitLegalConsentDto,
    @Req() req: any,
  ) {
    return this.profileService.submitLegalConsent(customer.id, dto, {
      ipAddress: req?.ip || req?.headers?.['x-forwarded-for'],
      userAgent: req?.headers?.['user-agent'],
      requestId: resolveRequestId(req),
    });
  }

  @Get('onboarding-progress')
  @ApiOperation({ summary: 'Get current customer onboarding progress and completed steps' })
  getOnboardingProgress(@CurrentCustomer() customer: any) {
    return this.profileService.getOnboardingProgress(customer.id);
  }

  @Post('complete-onboarding')
  @ApiOperation({ summary: 'Mark onboarding complete' })
  completeOnboarding(@CurrentCustomer() customer: any, @Body() dto: CompleteOnboardingDto) {
    return this.profileService.completeOnboarding(customer.id, dto);
  }

  @Get('completion')
  @ApiOperation({ summary: 'Get profile completion percentage' })
  getCompletion(@CurrentCustomer() customer: any) {
    return this.profileService.getCompletionStatus(customer.id);
  }

  @Post('photo')
  @ApiOperation({ summary: 'Upload profile photo' })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({
        destination: (_req: any, _file: any, cb: any) => {
          const dir = './uploads/profiles';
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
            : extMap[mime] || '.jpg';
          cb(null, `${randomUUID()}${ext}`);
        },
      }),
      fileFilter: (req: any, file: any, cb: any) => {
        const mime = String(file.mimetype || '').trim().toLowerCase();
        if (!['image/jpg', 'image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
          return cb(new BadRequestException('Only JPG, PNG, or WebP images are allowed.'), false);
        }
        cb(null, true);
      },
      limits: { fileSize: 10 * 1024 * 1024 },
    }),
  )
  async uploadPhoto(
    @CurrentCustomer() customer: any,
    @UploadedFile() file: any,
    @Req() req?: any,
    @Query('stageOnly') stageOnly?: string,
  ) {
    validateUpload(file, true);
    if (this.uploadsService?.registerFile) {
      const buffer = this.uploadsService.readDiskBufferAsync
        ? await this.uploadsService.readDiskBufferAsync(file.path)
        : this.uploadsService.readDiskBufferSafe(file.path);
      await this.uploadsService.registerFile(
        customer.id,
        file.filename,
        file.originalname || file.filename,
        file.mimetype || 'image/jpeg',
        false,
        buffer,
        file.size,
      );
    }
    const relativePath = `/uploads/profiles/${file.filename}`;
    const origin = buildProfileMediaOrigin(req);
    const photoUrl = origin ? `${origin}${relativePath}` : relativePath;
    if (String(stageOnly || '').toLowerCase() === 'true') {
      return { photoUrl, avatar: photoUrl, staged: true };
    }
    return this.profileService.updatePhoto(customer.id, photoUrl);
  }

  @Delete('photo')
  @ApiOperation({ summary: 'Remove profile photo' })
  deletePhoto(@CurrentCustomer() customer: any) {
    return this.profileService.deletePhoto(customer.id);
  }

  @Patch('location')
  @ApiOperation({ summary: 'Update customer location coordinates & city' })
  updateLocation(@CurrentCustomer() customer: any, @Body() body: UpdateLocationDto) {
    return this.profileService.updateLocation(customer.id, body);
  }

  @Post('location')
  @ApiOperation({ summary: 'Set customer location coordinates & city' })
  setLocation(@CurrentCustomer() customer: any, @Body() body: UpdateLocationDto) {
    return this.profileService.updateLocation(customer.id, body);
  }

  @Post('location/skip')
  @ApiOperation({ summary: 'Skip customer location step' })
  skipLocation(@CurrentCustomer() customer: any) {
    return this.profileService.skipLocation(customer.id);
  }

  @Patch('interests')
  @ApiOperation({ summary: 'Save onboarding or profile selected interests' })
  updateInterests(@CurrentCustomer() customer: any, @Body() body: UpdateInterestsDto) {
    return this.profileService.updateInterests(customer.id, body.interests);
  }

  @Get('change-requests')
  @ApiOperation({ summary: 'List my identity/photo profile change review requests' })
  listProfileChangeRequests(@CurrentCustomer() customer: any) {
    return this.changeRequests.listMine(customer.id);
  }

  @Post('change-requests')
  @ApiOperation({ summary: 'Submit locked identity or verified photo change for Admin review' })
  createProfileChangeRequest(
    @CurrentCustomer() customer: any,
    @Body() dto: CreateProfileChangeRequestDto,
  ) {
    return this.changeRequests.createRequest(customer.id, dto);
  }
}
