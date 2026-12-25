import { Controller, Get, Headers, HttpCode, HttpStatus, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  CUSTOMER_QA_FIXTURES,
  QA_FIXTURE_ENVIRONMENT,
  QA_FIXTURE_PROVIDER,
  QA_FIXTURE_STATUS,
  assertQaFixtureAllowed,
  hasValidQaHeader,
  isQaFixtureEnabled,
  isUserIdQaAllowlisted,
} from '../../common/utils/qa-fixture.util';

/**
 * Isolated QA-only fixture endpoints.
 * - Hard-denied in production, shared Azure dev/staging, or without distinct QA_ISOLATED_DATABASE_URL.
 * - Zero writes to ordinary customerKyc, booking, payment, or credit tables (zero races with live verification).
 * - Returns TEST_SIMULATED provenance ONLY — never real verified status, live booking access, or money.
 */
@ApiTags('QA Fixtures (Isolated QA Only)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('qa')
export class QaFixturesController {
  @Get('status')
  @ApiOperation({ summary: 'Check whether isolated QA fixtures are enabled for the caller' })
  getStatus(@Req() req: any, @Headers('x-qa-fixture-key') headerKey?: string) {
    const enabled = isQaFixtureEnabled();
    if (!enabled) {
      return { enabled: false, allowlisted: false, mode: 'disabled' as const };
    }
    const userId = String(req?.user?.sub || req?.user?.id || '').trim() || null;
    const allowlisted = hasValidQaHeader(headerKey) && isUserIdQaAllowlisted(userId);
    return {
      enabled,
      allowlisted,
      mode: allowlisted ? QA_FIXTURE_ENVIRONMENT : 'disabled',
    };
  }

  @Post('simulate/kyc')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Return isolated TEST_SIMULATED KYC fixture (never writes customerKyc or grants live access)' })
  simulateKyc(@Req() req: any, @Headers('x-qa-fixture-key') headerKey?: string) {
    const userId = String(req?.user?.sub || req?.user?.id || '').trim() || null;
    assertQaFixtureAllowed(userId, headerKey);

    return {
      success: true,
      status: QA_FIXTURE_STATUS,
      provider: QA_FIXTURE_PROVIDER,
      environment: QA_FIXTURE_ENVIRONMENT,
      isTestSimulated: true,
      persistedToLiveKyc: false,
      kycVerified: false,
      grantsLiveAccess: false,
      recordedAt: new Date().toISOString(),
      fixture: CUSTOMER_QA_FIXTURES.kyc,
      message: 'TEST_SIMULATED QA KYC fixture only. Live customer_kyc table untouched; real KYC is required for live bookings.',
    };
  }

  @Post('simulate/payment')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Return isolated TEST_SIMULATED payment fixture (never confirms live booking or debits money)' })
  simulatePayment(@Req() req: any, @Headers('x-qa-fixture-key') headerKey?: string) {
    const userId = String(req?.user?.sub || req?.user?.id || '').trim() || null;
    assertQaFixtureAllowed(userId, headerKey);

    return {
      success: true,
      status: QA_FIXTURE_STATUS,
      provider: QA_FIXTURE_PROVIDER,
      environment: QA_FIXTURE_ENVIRONMENT,
      isTestSimulated: true,
      persistedToLiveLedger: false,
      realPaymentCaptured: false,
      grantsLiveBooking: false,
      recordedAt: new Date().toISOString(),
      fixture: CUSTOMER_QA_FIXTURES.payment,
      message: 'TEST_SIMULATED payment fixture only. Real payment verification via Razorpay Test Checkout is required to confirm a booking.',
    };
  }
}
