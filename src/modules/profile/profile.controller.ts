import {
  Controller,
  Get,
  Patch,
  Post,
  Delete,
  Body,
  Req,
  UseGuards,
  UseInterceptors,
  UploadedFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { extname } from 'path';
import { randomUUID } from 'crypto';
import { validateUpload } from '../../common/utils/upload-content.util';
import { resolveRequestId } from '../../common/utils/request-id.util';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiConsumes } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { ProfileService } from './profile.service';
import { UpdateProfileDto, CompleteOnboardingDto, SubmitLegalConsentDto } from './dto/profile.dto';

@ApiTags('Profile')
@ApiBearerAuth('customer-jwt')
@UseGuards(JwtAuthGuard)
@Controller('profile')
export class ProfileController {
  constructor(private readonly profileService: ProfileService) {}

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
        destination: './uploads/profiles',
        filename: (req: any, file: any, cb: any) => {
          const uniqueName = `${randomUUID()}${extname(file.originalname)}`;
          cb(null, uniqueName);
        },
      }),
      fileFilter: (req: any, file: any, cb: any) => {
        if (!file.mimetype.match(/\/(jpg|jpeg|png|webp)$/)) {
          return cb(new Error('Only image files are allowed'), false);
        }
        cb(null, true);
      },
      limits: { fileSize: 10 * 1024 * 1024 },
    }),
  )
  uploadPhoto(@CurrentCustomer() customer: any, @UploadedFile() file: any) {
    validateUpload(file, true);
    const photoUrl = `/uploads/profiles/${file.filename}`;
    return this.profileService.updatePhoto(customer.id, photoUrl);
  }

  @Delete('photo')
  @ApiOperation({ summary: 'Remove profile photo' })
  deletePhoto(@CurrentCustomer() customer: any) {
    return this.profileService.deletePhoto(customer.id);
  }

  @Patch('location')
  @ApiOperation({ summary: 'Update customer location coordinates & city' })
  updateLocation(@CurrentCustomer() customer: any, @Body() body: any) {
    return this.profileService.updateLocation(customer.id, body);
  }

  @Post('location')
  @ApiOperation({ summary: 'Set customer location coordinates & city' })
  setLocation(@CurrentCustomer() customer: any, @Body() body: any) {
    return this.profileService.updateLocation(customer.id, body);
  }

  @Post('location/skip')
  @ApiOperation({ summary: 'Skip customer location step' })
  skipLocation(@CurrentCustomer() customer: any) {
    return this.profileService.skipLocation(customer.id);
  }

  @Patch('interests')
  @ApiOperation({ summary: 'Save onboarding or profile selected interests' })
  updateInterests(@CurrentCustomer() customer: any, @Body() body: { interests: string[] }) {
    return this.profileService.updateInterests(customer.id, body.interests);
  }
}
