import {
  Controller,
  Get,
  Patch,
  Post,
  Delete,
  Param,
  Body,
  Headers,
  UseGuards,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { AccountService } from './account.service';
import {
  verifyScopedAppealToken,
  verifySignedBearerSub,
} from '../../common/utils/appeal-token.util';
import {
  UpdateSettingsDto,
  UpdateNotificationPrefsDto,
  UpdateLanguagesDto,
  RequestOtpChangeMobileDto,
  VerifyChangeMobileDto,
  ReactivationRequestDto,
  AcknowledgeViolationDto,
} from './dto/account.dto';

@ApiTags('Account')
@ApiBearerAuth('customer-jwt')
@Controller('account')
export class AccountController {
  constructor(private readonly accountService: AccountService) {}

  private resolveCallerId(
    authorization?: string,
    appealTokenHeader?: string,
    bodyAppealToken?: string,
  ): string {
    const appeal = verifyScopedAppealToken(bodyAppealToken || appealTokenHeader);
    if (appeal?.userId) return appeal.userId;
    const jwtSub = verifySignedBearerSub(authorization);
    if (jwtSub) return jwtSub;
    throw new UnauthorizedException('Valid authentication or appeal token is required.');
  }

  @UseGuards(JwtAuthGuard)
  @Get('settings')
  @ApiOperation({ summary: 'Get account settings' })
  getSettings(@CurrentCustomer() customer: any) {
    return this.accountService.getSettings(customer.id);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('settings')
  @ApiOperation({ summary: 'Update account settings (whitelist-validated DTO)' })
  updateSettings(@CurrentCustomer() customer: any, @Body() body: UpdateSettingsDto) {
    return this.accountService.updateSettings(customer.id, body);
  }

  @UseGuards(JwtAuthGuard)
  @Get('sessions')
  @ApiOperation({ summary: 'Get active logged-in device sessions' })
  getActiveSessions(@CurrentCustomer() customer: any) {
    return this.accountService.getActiveSessions(customer.id, customer.currentSid);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('sessions/:id')
  @ApiOperation({ summary: 'Revoke active session' })
  revokeSession(@CurrentCustomer() customer: any, @Param('id') id: string) {
    return this.accountService.revokeSession(customer.id, id, customer.currentSid);
  }

  @UseGuards(JwtAuthGuard)
  @Get('blocked')
  @ApiOperation({ summary: 'List blocked users' })
  getBlockedUsers(@CurrentCustomer() customer: any) {
    return this.accountService.getBlockedUsers(customer.id);
  }

  @UseGuards(JwtAuthGuard)
  @Post('block/:id')
  @ApiOperation({ summary: 'Block user' })
  blockUser(@CurrentCustomer() customer: any, @Param('id') id: string) {
    return this.accountService.blockUser(customer.id, id);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('unblock/:id')
  @ApiOperation({ summary: 'Unblock user' })
  unblockUser(@CurrentCustomer() customer: any, @Param('id') id: string) {
    return this.accountService.unblockUser(customer.id, id);
  }

  @UseGuards(JwtAuthGuard)
  @Post('deactivate')
  @ApiOperation({ summary: 'Deactivate account' })
  deactivateAccount(@CurrentCustomer() customer: any) {
    return this.accountService.deactivateAccount(customer.id);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('delete')
  @ApiOperation({ summary: 'Delete account' })
  deleteAccount(@CurrentCustomer() customer: any) {
    return this.accountService.deleteAccount(customer.id);
  }

  @UseGuards(JwtAuthGuard)
  @Get('notification-preferences')
  @ApiOperation({ summary: 'Get notification preferences' })
  getNotificationPreferences(@CurrentCustomer() customer: any) {
    return this.accountService.getNotificationPreferences(customer.id);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('notification-preferences')
  @ApiOperation({ summary: 'Update notification preferences (whitelist-validated DTO)' })
  updateNotificationPreferences(@CurrentCustomer() customer: any, @Body() body: UpdateNotificationPrefsDto) {
    return this.accountService.updateNotificationPreferences(customer.id, body);
  }

  @UseGuards(JwtAuthGuard)
  @Get('languages')
  @ApiOperation({ summary: 'Get spoken and app languages' })
  getLanguages(@CurrentCustomer() customer: any) {
    return this.accountService.getLanguages(customer.id);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('languages')
  @ApiOperation({ summary: 'Update language settings' })
  updateLanguages(@CurrentCustomer() customer: any, @Body() body: UpdateLanguagesDto) {
    return this.accountService.updateLanguages(customer.id, body);
  }

  @Get('status')
  @ApiOperation({ summary: 'Get authenticated account moderation status, appeal state, and policy violation notice' })
  getAccountStatus(
    @Headers('authorization') authorization?: string,
    @Headers('x-appeal-token') appealToken?: string,
  ) {
    const customerId = this.resolveCallerId(authorization, appealToken);
    return this.accountService.getAccountStatus(customerId);
  }

  @Post('policy-violation/acknowledge')
  @ApiOperation({ summary: 'Acknowledge an assigned policy violation notice' })
  acknowledgePolicyViolation(
    @Body() body: AcknowledgeViolationDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-appeal-token') appealToken?: string,
  ) {
    const customerId = this.resolveCallerId(authorization, appealToken);
    return this.accountService.acknowledgePolicyViolation(customerId, body.violationId);
  }

  @Post('reactivate-request')
  @ApiOperation({ summary: 'Submit account reactivation review request' })
  submitReactivationRequest(
    @Body() body: ReactivationRequestDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-appeal-token') appealToken?: string,
  ) {
    let resolvedCustomerId: string | undefined;
    if (authorization || appealToken || body?.appealToken) {
      resolvedCustomerId = this.resolveCallerId(authorization, appealToken, body?.appealToken);
    }
    return this.accountService.submitReactivationRequest({
      ...body,
      customerId: resolvedCustomerId,
    });
  }

  @UseGuards(JwtAuthGuard)
  @Post('data-export')
  @ApiOperation({ summary: 'Export customer account summary data' })
  requestDataExport(@CurrentCustomer() customer: any) {
    return this.accountService.requestDataExport(customer.id);
  }

  @UseGuards(JwtAuthGuard)
  @Post('change-mobile/request-otp')
  @ApiOperation({ summary: 'Request OTPs for old and new mobile numbers' })
  requestChangeMobileOtp(
    @CurrentCustomer() customer: any,
    @Body() body: RequestOtpChangeMobileDto,
  ) {
    return this.accountService.requestChangeMobileOtp(customer.id, body.oldPhone, body.newPhone);
  }

  @UseGuards(JwtAuthGuard)
  @Post('change-mobile/verify')
  @ApiOperation({ summary: 'Verify both OTPs and commit mobile number update' })
  verifyChangeMobile(
    @CurrentCustomer() customer: any,
    @Body() body: VerifyChangeMobileDto,
  ) {
    return this.accountService.verifyChangeMobile(
      customer.id,
      body.oldPhone,
      body.newPhone,
      body.oldOtp,
      body.newOtp,
    );
  }
}
