import { Controller, Get, Post, Body, Param, Res, UseGuards, HttpCode, HttpStatus, BadRequestException } from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags, ApiOperation, ApiResponse, ApiHeader, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, IsIn } from 'class-validator';
import { KycService } from './kyc.service';
import { InternalServiceGuard } from '../../common/guards/internal-service.guard';

export class UpdateVerificationStatusDto {
  @ApiProperty({ description: 'Customer ID' })
  @IsString()
  @IsNotEmpty()
  customerId!: string;

  @ApiProperty({ description: 'Verification decision status', enum: ['approved', 'rejected', 'resubmit_required', 'REQUEST_RESUBMISSION'] })
  @IsString()
  @IsNotEmpty()
  @IsIn(['approved', 'rejected', 'APPROVED', 'REJECTED', 'resubmit_required', 'RESUBMIT_REQUIRED', 'request_resubmission', 'REQUEST_RESUBMISSION'])
  status!: string;

  @ApiPropertyOptional({ description: 'Rejection or approval reason notes' })
  @IsString()
  @IsOptional()
  reason?: string;
}

export class DecisionParamDto {
  @ApiProperty({ description: 'Verification decision status', enum: ['approved', 'rejected', 'resubmit_required', 'REQUEST_RESUBMISSION'] })
  @IsString()
  @IsNotEmpty()
  @IsIn(['approved', 'rejected', 'APPROVED', 'REJECTED', 'resubmit_required', 'RESUBMIT_REQUIRED', 'request_resubmission', 'REQUEST_RESUBMISSION'])
  status!: string;

  @ApiPropertyOptional({ description: 'Rejection or approval reason notes' })
  @IsString()
  @IsOptional()
  reason?: string;
}

@ApiTags('Internal - KYC')
@Controller('internal')
@UseGuards(InternalServiceGuard)
export class InternalKycController {
  constructor(private readonly kycService: KycService) {}

  @Post('verification-status')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S endpoint for Admin backend to sync KYC verification decision' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true, description: 'Internal S2S Secret Key' })
  @ApiResponse({ status: 200, description: 'Customer verification status updated successfully' })
  @ApiResponse({ status: 400, description: 'Missing customerId or status' })
  @ApiResponse({ status: 401, description: 'Unauthorized internal token' })
  async handleVerificationStatus(@Body() body: UpdateVerificationStatusDto) {
    if (!body?.customerId || !body?.status) {
      throw new BadRequestException('customerId and status (approved | rejected) are required');
    }
    return this.kycService.updateVerificationStatus(body.customerId, body.status, body.reason);
  }

  @Post('customers/:customerId/verification-decision')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S endpoint matching Admin S2S webhook for customer verification decision' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true, description: 'Internal S2S Secret Key' })
  async handleCustomerVerificationDecision(
    @Param('customerId') customerId: string,
    @Body() body: DecisionParamDto,
  ) {
    if (!customerId || !body?.status) {
      throw new BadRequestException('customerId and status (approved | rejected) are required');
    }
    return this.kycService.updateVerificationStatus(customerId, body.status, body.reason);
  }

  @Get('customers/:customerId/review-evidence')
  @ApiOperation({ summary: 'Internal S2S complete live review evidence bundle for Admin KYC/profile review' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true, description: 'Internal S2S Secret Key' })
  async getCustomerReviewEvidence(@Param('customerId') customerId: string) {
    return this.kycService.getReviewEvidence(customerId);
  }

  @Get('customers/:customerId/kyc/media/:slot')
  @ApiOperation({ summary: 'Internal S2S stream of private customer KYC media (no-store, Admin proxy only)' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true, description: 'Internal S2S Secret Key' })
  async streamCustomerKycMedia(
    @Param('customerId') customerId: string,
    @Param('slot') slot: string,
    @Res() res: Response,
  ) {
    return this.kycService.streamPrivateKycMedia(customerId, slot, res);
  }

  @Post('bookings/customers/:customerId/verification-decision')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Legacy alias for Admin S2S webhook' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true, description: 'Internal S2S Secret Key' })
  async handleLegacyCustomerVerificationDecision(
    @Param('customerId') customerId: string,
    @Body() body: DecisionParamDto,
  ) {
    if (!customerId || !body?.status) {
      throw new BadRequestException('customerId and status (approved | rejected) are required');
    }
    return this.kycService.updateVerificationStatus(customerId, body.status, body.reason);
  }
}
