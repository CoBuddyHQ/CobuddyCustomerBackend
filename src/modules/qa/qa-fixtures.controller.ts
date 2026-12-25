import { Controller, Get, Headers, HttpCode, HttpStatus, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CUSTOMER_QA_FIXTURES,
  QA_FIXTURE_ENVIRONMENT,
  QA_FIXTURE_PROVIDER,
  QA_FIXTURE_STATUS,
  assertQaFixtureAllowed,
  hasValidQaHeader,
  isPhoneQaAllowlisted,
  isQaFixtureEnabled,
} from '../../common/utils/qa-fixture.util';

/**
 * Isolated QA-only fixture endpoints.
 * Hard-denied in production, when QA_FIXTURES_ENABLED !== 'true', or for non-allowlisted accounts.
 * Persists TEST_SIMULATED provenance ONLY — never real verified status, live booking access, or money.
 */
@ApiTags('QA Fixtures (Non-Production Only)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('qa')
export class QaFixturesController {
  constructor(private readonly prisma: PrismaService) {}

  private async resolvePhone(req: any): Promise<string | null> {
    if (req?.user?.phone) return String(req.user.phone);
    const id = req?.user?.sub || req?.user?.id;
    if (!id) return null;
    const customer = await this.prisma.customer.findUnique({
      where: { id },
      select: { phone: true },
    });
    return customer?.phone ?? null;
  }

  @Get('status')
  @ApiOperation({ summary: 'Check whether isolated QA fixtures are enabled for the caller' })
  async getStatus(@Req() req: any, @Headers('x-qa-fixture-key') headerKey?: string) {
    const enabled = isQaFixtureEnabled();
    if (!enabled) {
      return { enabled: false, allowlisted: false, mode: 'disabled' as const };
    }
    const phone = await this.resolvePhone(req);
    const allowlisted = hasValidQaHeader(headerKey) && isPhoneQaAllowlisted(phone);
    return {
      enabled,
      allowlisted,
      mode: allowlisted ? QA_FIXTURE_ENVIRONMENT : 'disabled',
    };
  }

  @Post('simulate/kyc')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record TEST_SIMULATED KYC fixture (never grants verified status or live bookings)' })
  async simulateKyc(@Req() req: any, @Headers('x-qa-fixture-key') headerKey?: string) {
    const customerId: string = req?.user?.sub || req?.user?.id;
    const phone = await this.resolvePhone(req);
    assertQaFixtureAllowed(phone, headerKey);

    const existing = await this.prisma.customerKyc.findUnique({
      where: { customerId },
      select: { status: true, digilockerMeta: true },
    });
    const prevMeta =
      existing?.digilockerMeta && typeof existing.digilockerMeta === 'object' && !Array.isArray(existing.digilockerMeta)
        ? (existing.digilockerMeta as Record<string, unknown>)
        : {};
    const qaMeta = {
      provider: QA_FIXTURE_PROVIDER,
      environment: QA_FIXTURE_ENVIRONMENT,
      status: QA_FIXTURE_STATUS,
      syntheticRef: CUSTOMER_QA_FIXTURES.kyc.syntheticRef,
      isTestSimulated: true,
      grantsLiveAccess: false,
      recordedAt: new Date().toISOString(),
    };
    // Never overwrite real verified/approved KYC and never promote status to 'verified'.
    const nextStatus = existing?.status === 'verified' ? existing.status : 'unverified';
    await this.prisma.customerKyc.upsert({
      where: { customerId },
      update: {
        status: nextStatus as any,
        digilockerMeta: { ...prevMeta, qaFixture: qaMeta },
      },
      create: {
        customerId,
        docType: 'AADHAAR',
        status: 'unverified' as any,
        digilockerMeta: { qaFixture: qaMeta },
      },
    });

    return {
      success: true,
      status: QA_FIXTURE_STATUS,
      provider: QA_FIXTURE_PROVIDER,
      environment: QA_FIXTURE_ENVIRONMENT,
      isTestSimulated: true,
      kycVerified: false,
      grantsLiveAccess: false,
      fixture: CUSTOMER_QA_FIXTURES.kyc,
      message: 'TEST_SIMULATED QA KYC fixture recorded. Real KYC verification is still required for live bookings.',
    };
  }

  @Post('simulate/payment')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Return documented TEST_SIMULATED payment fixture (never confirms live booking or debits money)' })
  async simulatePayment(@Req() req: any, @Headers('x-qa-fixture-key') headerKey?: string) {
    const phone = await this.resolvePhone(req);
    assertQaFixtureAllowed(phone, headerKey);

    return {
      success: true,
      status: QA_FIXTURE_STATUS,
      provider: QA_FIXTURE_PROVIDER,
      environment: QA_FIXTURE_ENVIRONMENT,
      isTestSimulated: true,
      realPaymentCaptured: false,
      grantsLiveBooking: false,
      recordedAt: new Date().toISOString(),
      fixture: CUSTOMER_QA_FIXTURES.payment,
      message: 'TEST_SIMULATED payment fixture only. Real payment verification via Razorpay Test Checkout is required to confirm a booking.',
    };
  }
}
