import { Controller, Get, Post, Delete, Patch, Body, Param, Query, UseGuards } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiQuery } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { WalletService } from './wallet.service';

@ApiTags('Wallet')
@ApiBearerAuth('customer-jwt')
@UseGuards(JwtAuthGuard)
@Controller('wallet')
export class WalletController {
  constructor(private readonly walletService: WalletService) {}

  @Get('balance')
  @ApiOperation({ summary: 'Get booking-only CoBuddy Credits balance and bucket breakdown' })
  getBalance(@CurrentCustomer() customer: any) {
    return this.walletService.getBalance(customer.id);
  }

  @Post('pay-booking')
  @ApiOperation({ summary: 'Pay an accepted booking using isolated CoBuddy Credits' })
  payBookingWithCredits(
    @CurrentCustomer() customer: any,
    @Body() body: { bookingId: string; bucket?: 'paid' | 'promo' | 'test' },
  ) {
    return this.walletService.payBookingWithCredits(
      customer.id,
      body?.bookingId,
      body?.bucket,
    );
  }

  @Get('transactions')
  @ApiOperation({ summary: 'Get transaction history' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  getTransactions(
    @CurrentCustomer() customer: any,
    @Query('page') page = '1',
    @Query('limit') limit = '20',
  ) {
    return this.walletService.getTransactions(customer.id, parseInt(page), parseInt(limit));
  }

  @Get('transactions/:id')
  @ApiOperation({ summary: 'Get transaction detail' })
  getTransaction(@CurrentCustomer() customer: any, @Param('id') id: string) {
    return this.walletService.getTransaction(customer.id, id);
  }

  @Get('payment-methods')
  @ApiOperation({ summary: 'Get saved payment methods' })
  getPaymentMethods(@CurrentCustomer() customer: any) {
    return this.walletService.getPaymentMethods(customer.id);
  }

  @Post('payment-methods')
  @ApiOperation({ summary: 'Add a payment method' })
  addPaymentMethod(@CurrentCustomer() customer: any, @Body() body: any) {
    return this.walletService.addPaymentMethod(customer.id, body);
  }

  @Delete('payment-methods/:id')
  @ApiOperation({ summary: 'Remove a payment method' })
  deletePaymentMethod(@CurrentCustomer() customer: any, @Param('id') id: string) {
    return this.walletService.deletePaymentMethod(customer.id, id);
  }

  @Patch('payment-methods/:id/default')
  @ApiOperation({ summary: 'Set default verified payment method' })
  setDefaultPaymentMethod(@CurrentCustomer() customer: any, @Param('id') id: string) {
    return this.walletService.setDefaultPaymentMethod(customer.id, id);
  }

  @Get('bank-accounts')
  @ApiOperation({ summary: 'List legacy saved bank accounts (read-only; linking disabled)' })
  getBankAccounts(@CurrentCustomer() customer: any) {
    return this.walletService.getBankAccounts(customer.id);
  }

  @Post('bank-accounts')
  @ApiOperation({ summary: 'DISABLED: Bank-account linking for customer withdrawals is disabled in all environments' })
  addBankAccount(@CurrentCustomer() customer: any, @Body() body: { accName: string; accNumber: string; ifsc: string }) {
    return this.walletService.addBankAccount(customer.id, body);
  }

  @Delete('bank-accounts/:id')
  @ApiOperation({ summary: 'Remove a legacy saved bank account' })
  deleteBankAccount(@CurrentCustomer() customer: any, @Param('id') id: string) {
    return this.walletService.deleteBankAccount(customer.id, id);
  }

  @Get('withdrawal-methods')
  @ApiOperation({ summary: 'DISABLED: Returns empty array — customer credits cannot be withdrawn' })
  getWithdrawalMethods(@CurrentCustomer() customer: any) {
    return this.walletService.getWithdrawalMethods(customer.id);
  }

  @Post('withdraw')
  @ApiOperation({ summary: 'DISABLED: Customer withdrawals are disabled in every environment' })
  withdrawMoney(@CurrentCustomer() customer: any, @Body() body: { amount: number; methodId?: string; type?: string }) {
    return this.walletService.withdrawMoney(customer.id, body);
  }
}
