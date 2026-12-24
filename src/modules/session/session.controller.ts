import { Controller, Get, Post, Patch, Param, Body, UseGuards } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { SessionService } from './session.service';
import { SessionExtensionService } from './session-extension.service';
import { UpdateCustomerSessionLocationDto } from './dto/session-location.dto';
import { CheckInDto } from './dto/check-in.dto';

@ApiTags('Sessions')
@ApiBearerAuth('customer-jwt')
@UseGuards(JwtAuthGuard)
@Controller('sessions')
export class SessionController {
  constructor(
    private readonly sessionService: SessionService,
    private readonly sessionExtensionService: SessionExtensionService,
  ) {}

  @Get('current')
  @ApiOperation({ summary: 'Get current active session' })
  getCurrentSession(@CurrentCustomer() customer: any) {
    return this.sessionService.getCurrentSession(customer.id);
  }

  @Get('booking/:bookingId')
  @ApiOperation({ summary: 'Get session status for a customer-owned booking' })
  getSessionForBooking(
    @CurrentCustomer() customer: any,
    @Param('bookingId') bookingId: string,
  ) {
    return this.sessionService.getSessionForBooking(customer.id, bookingId);
  }

  @Get('history')
  @ApiOperation({ summary: 'Get session history' })
  getHistory(@CurrentCustomer() customer: any) {
    return this.sessionService.listSessionHistory(customer.id);
  }

  @Post('check-in')
  @ApiOperation({ summary: 'Check in to session using booking ID' })
  checkIn(
    @CurrentCustomer() customer: any,
    @Body() body: CheckInDto,
  ) {
    return this.sessionService.checkIn(customer.id, body.bookingId);
  }

  @Get(':id/pass')
  @ApiOperation({ summary: 'Get digital session pass' })
  getPass(@CurrentCustomer() customer: any, @Param('id') id: string) {
    return this.sessionService.getSessionPass(customer.id, id);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get session by id' })
  getSessionById(@CurrentCustomer() customer: any, @Param('id') id: string) {
    return this.sessionService.getSessionById(customer.id, id);
  }

  @Patch(':id/extend')
  @ApiOperation({ summary: 'Legacy direct extend endpoint (disabled; use POST /sessions/:id/extensions)' })
  extend(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Body() body: { extraMinutes: number },
  ) {
    return this.sessionService.extendSession(customer.id, id, body.extraMinutes);
  }

  @Post(':id/extensions/quote')
  @ApiOperation({ summary: 'Get exact server-calculated quote for a session extension' })
  quoteExtension(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Body() body: { extraMinutes: number },
  ) {
    return this.sessionExtensionService.quoteExtension(customer.id, id, body.extraMinutes);
  }

  @Post(':id/extensions')
  @ApiOperation({ summary: 'Create a PENDING session extension request awaiting Companion approval' })
  createExtensionRequest(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Body() body: { extraMinutes: number; idempotencyKey?: string },
  ) {
    return this.sessionExtensionService.createExtensionRequest(
      customer.id,
      id,
      body.extraMinutes,
      body.idempotencyKey,
    );
  }

  @Get(':id/extensions')
  @ApiOperation({ summary: 'List extension requests and authoritative session clock for recovery' })
  listSessionExtensions(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
  ) {
    return this.sessionExtensionService.listSessionExtensions(customer.id, id);
  }

  @Post(':id/extensions/:extId/cancel')
  @ApiOperation({ summary: 'Cancel an unpaid extension request' })
  cancelExtensionRequest(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Param('extId') extId: string,
  ) {
    return this.sessionExtensionService.cancelExtensionRequest(customer.id, id, extId);
  }

  @Post(':id/extensions/:extId/pay')
  @ApiOperation({ summary: 'Pay for an accepted extension request via Razorpay Checkout or CoBuddy Credits' })
  payExtension(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Param('extId') extId: string,
    @Body() body: { paymentMethod: 'razorpay' | 'credits'; creditBucket?: 'paid' | 'promo' | 'test' },
  ) {
    return this.sessionExtensionService.initiateOrPayExtension(
      customer.id,
      id,
      extId,
      body.paymentMethod,
      body.creditBucket,
    );
  }

  @Patch(':id/end')
  @ApiOperation({ summary: 'End session early or on time' })
  endSession(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Body() body: { tip?: number },
  ) {
    return this.sessionService.endSession(customer.id, id, body.tip);
  }

  @Post(':id/tip')
  @ApiOperation({ summary: 'Add a tip/gratuity for companion' })
  submitTip(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Body() body: { amount: number; paymentMethod?: string },
  ) {
    return this.sessionService.submitTip(customer.id, id, body.amount, body.paymentMethod);
  }

  @Post(':id/feedback')
  @ApiOperation({ summary: 'Submit post-session quick sentiment & tags feedback' })
  submitFeedback(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Body() body: { sentiment: 'up' | 'down'; tags: string[] },
  ) {
    return this.sessionService.submitFeedback(customer.id, id, body.sentiment, body.tags);
  }

  @Post(':id/location')
  @ApiOperation({ summary: 'Send consented live GPS coordinates during active session' })
  updateLocation(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Body() body: UpdateCustomerSessionLocationDto,
  ) {
    return this.sessionService.updateSessionLocation(customer.id, id, body);
  }

  @Post(':id/location/stop')
  @ApiOperation({ summary: 'Stop live GPS sharing for active session' })
  stopLocation(@CurrentCustomer() customer: any, @Param('id') id: string) {
    return this.sessionService.stopSessionLocation(customer.id, id);
  }
}
