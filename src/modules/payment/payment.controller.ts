import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Query,
  UseGuards,
  Headers,
  Req,
  Res,
  BadRequestException,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { PaymentService } from './payment.service';
import {
  CreatePaymentOrderDto,
  CreateWalletTopupDto,
  MarkOrderFailedDto,
  VerifyPaymentDto,
} from './dto/payment.dto';

@ApiTags('Payments')
@Controller('payments')
export class PaymentController {
  constructor(private readonly paymentService: PaymentService) {}

  @Post('create-order')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('customer-jwt')
  @ApiOperation({ summary: 'Create Razorpay order for booking payment' })
  createOrder(
    @CurrentCustomer() customer: { id: string },
    @Body() body: CreatePaymentOrderDto,
  ) {
    return this.paymentService.createOrder(customer.id, body.bookingId);
  }

  @Post('confirm-booking')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('customer-jwt')
  @ApiOperation({ summary: 'Complete payment and confirm booking' })
  confirmBooking(
    @CurrentCustomer() customer: { id: string },
    @Body() body: { bookingId: string },
  ) {
    if (!body?.bookingId) throw new BadRequestException('bookingId is required');
    return this.paymentService.confirmBookingPayment(customer.id, body.bookingId);
  }

  @Post('verify')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('customer-jwt')
  @ApiOperation({ summary: 'Verify Razorpay payment signature' })
  verifyPayment(
    @CurrentCustomer() customer: { id: string },
    @Body() body: VerifyPaymentDto,
  ) {
    return this.paymentService.verifyPayment(customer.id, body);
  }

  @Get('order/:orderId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('customer-jwt')
  @ApiOperation({ summary: 'Get Razorpay order status' })
  getOrderStatus(
    @CurrentCustomer() customer: { id: string },
    @Param('orderId') orderId: string,
  ) {
    return this.paymentService.getOrderStatus(customer.id, orderId);
  }

  @Get('booking/:bookingId/latest-order')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('customer-jwt')
  @ApiOperation({ summary: 'Get latest payment order and status for a booking' })
  getLatestBookingOrder(
    @CurrentCustomer() customer: { id: string },
    @Param('bookingId') bookingId: string,
  ) {
    return this.paymentService.getLatestBookingOrder(customer.id, bookingId);
  }

  @Post('order/:orderId/mark-failed')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('customer-jwt')
  @ApiOperation({ summary: 'Record failed Razorpay attempt before retry' })
  markOrderFailed(
    @CurrentCustomer() customer: { id: string },
    @Param('orderId') orderId: string,
  ) {
    return this.paymentService.markOrderFailed(customer.id, orderId);
  }

  @Get('checkout/:orderId')
  @ApiOperation({ summary: 'Render signed Razorpay Standard Checkout page' })
  async renderCheckout(
    @Param('orderId') orderId: string,
    @Query('token') token: string,
    @Res() res: Response,
  ) {
    const html = await this.paymentService.renderHostedCheckoutHtml(orderId, token || '');
    return res.type('text/html; charset=utf-8').send(html);
  }

  @Post('checkout/:orderId/verify')
  @ApiOperation({ summary: 'Verify Razorpay payment from hosted checkout session' })
  verifyHostedCheckout(
    @Param('orderId') orderId: string,
    @Query('token') token: string,
    @Body() body: VerifyPaymentDto,
  ) {
    return this.paymentService.verifyHostedCheckout(orderId, token || '', body);
  }

  @Post('checkout/:orderId/mark-failed')
  @ApiOperation({ summary: 'Record failed Razorpay attempt from hosted checkout session' })
  markHostedCheckoutFailed(
    @Param('orderId') orderId: string,
    @Query('token') token: string,
    @Body() body: MarkOrderFailedDto,
  ) {
    return this.paymentService.markHostedCheckoutFailed(orderId, token || '', body);
  }

  @Post('tip/create-order')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('customer-jwt')
  @ApiOperation({ summary: 'Create verified Razorpay order for session gratuity tip' })
  createTipOrder(
    @CurrentCustomer() customer: { id: string },
    @Body() body: { sessionId: string; amount: number },
  ) {
    if (!body?.sessionId) throw new BadRequestException('sessionId is required');
    return this.paymentService.createTipOrder(customer.id, body.sessionId, body.amount);
  }

  @Post('tip/verify')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('customer-jwt')
  @ApiOperation({ summary: 'Verify Razorpay gratuity tip signature and capture status' })
  verifyTipPayment(
    @CurrentCustomer() customer: { id: string },
    @Body() body: VerifyPaymentDto,
  ) {
    return this.paymentService.verifyTipPayment(customer.id, body);
  }

  @Post('extension/verify')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('customer-jwt')
  @ApiOperation({ summary: 'Verify Razorpay session extension payment signature and capture status' })
  verifyExtensionPayment(
    @CurrentCustomer() customer: { id: string },
    @Body() body: VerifyPaymentDto,
  ) {
    return this.paymentService.verifyExtensionPayment(customer.id, body);
  }

  @Post('add-money/create-order')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('customer-jwt')
  @ApiOperation({ summary: 'Create Razorpay order to top up wallet' })
  addMoney(
    @CurrentCustomer() customer: { id: string },
    @Body() body: CreateWalletTopupDto,
  ) {
    return this.paymentService.addMoney(
      customer.id,
      body.amount,
      body.description,
    );
  }

  @Post('add-money/verify')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('customer-jwt')
  @ApiOperation({ summary: 'Verify wallet top-up payment and credit wallet' })
  verifyWalletTopup(
    @CurrentCustomer() customer: { id: string },
    @Body() body: VerifyPaymentDto,
  ) {
    return this.paymentService.verifyWalletTopup(customer.id, body);
  }

  @Post('webhook')
  @ApiOperation({
    summary: 'Razorpay webhook handler for async payment events',
  })
  handleWebhook(
    @Headers('x-razorpay-signature') signature: string,
    @Req() req: RawBodyRequest<Request>,
  ) {
    if (!req.rawBody)
      throw new BadRequestException('Raw webhook body is required.');
    return this.paymentService.handleWebhook(signature || '', req.rawBody);
  }
}
