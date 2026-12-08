import * as crypto from 'crypto';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ServiceUnavailableException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CompanionClientService } from '../companion-client/companion-client.service';

@Injectable()
export class WalletService {
  constructor(
    private prisma: PrismaService,
    @Optional() private readonly companionClient?: CompanionClientService,
  ) {}

  async getBalance(customerId: string) {
    const [wallet, customer, bundle] = await Promise.all([
      this.prisma.customerWallet.findUnique({ where: { customerId } }),
      this.prisma.customer.findUnique({
        where: { id: customerId },
        select: { kycStatus: true },
      }),
      this.companionClient?.getMasterDataBundle?.().catch(() => null) ?? Promise.resolve(null),
    ]);
    if (!wallet) throw new NotFoundException('Wallet not found');

    const nonKycMax = Number(
      bundle?.systemConfig?.walletBalanceLimits?.nonKycMax ??
        bundle?.defaults?.nonKycMaxWalletBalance ??
        10000,
    );
    const kycVerifiedMax = bundle?.systemConfig?.walletBalanceLimits?.kycVerifiedMax ?? null;

    return {
      balance: wallet.balance,
      pendingRefunds: wallet.pendingRefunds,
      escrowHeld: wallet.escrowHeld,
      currency: wallet.currency,
      kycStatus: customer?.kycStatus ?? 'unverified',
      kycLimit: customer?.kycStatus !== 'verified' ? nonKycMax : kycVerifiedMax,
    };
  }

  async getTransactions(customerId: string, page = 1, limit = 20) {
    const skip = (page - 1) * limit;
    const [transactions, total] = await Promise.all([
      this.prisma.customerTransaction.findMany({
        where: { customerId },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.customerTransaction.count({ where: { customerId } }),
    ]);

    return {
      transactions: transactions.map(this.buildTransactionResponse),
      data: transactions.map(this.buildTransactionResponse),
      // Top-level for frontend: raw?.total ?? raw?.data?.length
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      // Nested for backwards compat
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async getTransaction(customerId: string, txId: string) {
    const tx = await this.prisma.customerTransaction.findFirst({
      where: { id: txId, customerId },
      include: { booking: true },
    });
    if (!tx) throw new NotFoundException('Transaction not found');
    return this.buildTransactionResponse(tx);
  }

  async getPaymentMethods(customerId: string) {
    return this.prisma.customerPaymentMethod.findMany({
      where: { customerId, isVerified: true },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });
  }

  private isSimulatedPaymentsEnabled(): boolean {
    return (
      process.env.ALLOW_SIMULATED_PAYMENTS === 'true' &&
      process.env.NODE_ENV !== 'production'
    );
  }

  async addPaymentMethod(customerId: string, data: {
    type: string;
    title: string;
    sub?: string;
    icon?: string;
    maskedNumber?: string;
    isDefault?: boolean;
  }) {
    if (!this.isSimulatedPaymentsEnabled()) {
      throw new ServiceUnavailableException(
        'Secure payment-method tokenization is not configured. No payment method was stored.',
      );
    }

    const type = String(data?.type || '').trim().toLowerCase();
    if (!['upi', 'card', 'netbanking', 'wallet', 'bank_account'].includes(type)) {
      throw new BadRequestException('Unsupported payment method type.');
    }

    const rawTitle = String(data?.title || '').trim();
    if (!rawTitle) {
      throw new BadRequestException('Payment method label is required.');
    }

    const rawSub = data?.sub ? String(data.sub).trim() : undefined;
    if (type === 'upi') {
      const upiId = rawSub || rawTitle;
      if (!/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(upiId)) {
        throw new BadRequestException('Enter a valid UPI ID (e.g., name@okaxis).');
      }
    }

    const digits = String(data?.maskedNumber || '').replace(/\D/g, '');
    const maskedNumber =
      type === 'card'
        ? (digits.length >= 4 ? `•••• ${digits.slice(-4)}` : data?.maskedNumber || '•••• 0000')
        : data?.maskedNumber || rawSub || rawTitle;

    const icon =
      data?.icon ||
      (type === 'upi'
        ? 'cellphone-wireless'
        : type === 'bank_account'
          ? 'bank'
          : 'credit-card-outline');

    return this.prisma.$transaction(async (tx) => {
      if (data?.isDefault) {
        await tx.customerPaymentMethod.updateMany({
          where: { customerId },
          data: { isDefault: false },
        });
      }
      return tx.customerPaymentMethod.create({
        data: {
          customerId,
          type: type as any,
          title: rawTitle,
          sub: rawSub || maskedNumber,
          icon,
          maskedNumber,
          isDefault: Boolean(data?.isDefault),
          isVerified: true,
        },
      });
    });
  }

  async deletePaymentMethod(customerId: string, methodId: string) {
    const method = await this.prisma.customerPaymentMethod.findFirst({
      where: { id: methodId, customerId },
    });
    if (!method) throw new NotFoundException('Payment method not found');
    await this.prisma.customerPaymentMethod.delete({ where: { id: methodId } });
    return { message: 'Payment method removed' };
  }

  async setDefaultPaymentMethod(customerId: string, methodId: string) {
    return this.prisma.$transaction(async (tx) => {
      const method = await tx.customerPaymentMethod.findFirst({
        where: { id: methodId, customerId, isVerified: true },
        select: { id: true },
      });
      if (!method) throw new NotFoundException('Verified payment method not found');
      await tx.customerPaymentMethod.updateMany({
        where: { customerId },
        data: { isDefault: false },
      });
      await tx.customerPaymentMethod.updateMany({
        where: { id: method.id, customerId, isVerified: true },
        data: { isDefault: true },
      });
      return tx.customerPaymentMethod.findFirst({ where: { id: method.id, customerId } });
    });
  }

  async getBankAccounts(customerId: string) {
    return this.prisma.customerPaymentMethod.findMany({
      where: { customerId, type: 'bank_account', isVerified: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  async addBankAccount(customerId: string, data: { accName: string; accNumber: string; ifsc: string }) {
    if (!this.isSimulatedPaymentsEnabled()) {
      throw new ServiceUnavailableException(
        'Bank-account verification is not configured. No bank account was saved.',
      );
    }

    const accName = String(data?.accName || '').trim();
    const cleanAcc = String(data?.accNumber || '').replace(/\s+/g, '');
    const ifsc = String(data?.ifsc || '').trim().toUpperCase();

    if (!accName || accName.length < 2) {
      throw new BadRequestException('Account holder name is required.');
    }
    if (!/^\d{9,18}$/.test(cleanAcc)) {
      throw new BadRequestException('Bank account number must be 9 to 18 digits.');
    }
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
      throw new BadRequestException('Enter a valid 11-character IFSC code.');
    }

    const masked = `••••${cleanAcc.slice(-4)}`;
    return this.prisma.customerPaymentMethod.create({
      data: {
        customerId,
        type: 'bank_account',
        title: `${accName} • ${ifsc.slice(0, 4)}`,
        sub: `${masked} • ${ifsc}`,
        icon: 'bank',
        maskedNumber: masked,
        isVerified: true,
        isDefault: false,
      },
    });
  }

  async deleteBankAccount(customerId: string, id: string) {
    const bank = await this.prisma.customerPaymentMethod.findFirst({
      where: { id, customerId, type: 'bank_account' },
    });
    if (!bank) throw new NotFoundException('Bank account not found');
    await this.prisma.customerPaymentMethod.delete({ where: { id } });
    return { message: 'Bank account deleted successfully' };
  }

  async getWithdrawalMethods(customerId: string) {
    const methods = await this.prisma.customerPaymentMethod.findMany({
      where: { customerId, isVerified: true, type: { in: ['bank_account', 'upi'] } },
      orderBy: { createdAt: 'desc' },
    });
    return methods.map((m) => ({
      id: m.id,
      type: m.type === 'bank_account' ? 'bank' : 'upi',
      title: m.title,
      sub: m.sub ?? m.maskedNumber ?? '',
      icon: m.icon ?? (m.type === 'bank_account' ? 'bank' : 'cellphone-wireless'),
      isDefault: m.isDefault,
    }));
  }

  async withdrawMoney(customerId: string, data: { amount: number; methodId?: string; type?: string }) {
    if (!this.isSimulatedPaymentsEnabled()) {
      throw new ServiceUnavailableException(
        'Payout processing is not configured. No funds were debited or transfer initiated.',
      );
    }

    const amount = Number(data?.amount);
    if (!Number.isFinite(amount) || amount < 100 || Math.round(amount * 100) !== amount * 100) {
      throw new BadRequestException('Withdrawal amount must be at least ₹100.');
    }

    return this.prisma.$transaction(async (tx) => {
      const wallet = await tx.customerWallet.findUnique({ where: { customerId } });
      if (!wallet) throw new NotFoundException('Wallet not found');
      if (wallet.balance < amount) {
        throw new BadRequestException(`Insufficient wallet balance (available ₹${wallet.balance}).`);
      }

      let payoutLabel = 'Registered Bank / UPI';
      if (data?.methodId) {
        const method = await tx.customerPaymentMethod.findFirst({
          where: { id: data.methodId, customerId, isVerified: true },
        });
        if (!method) {
          throw new NotFoundException('Selected verified withdrawal method not found.');
        }
        payoutLabel = `${method.title}${method.sub ? ` (${method.sub})` : ''}`;
      } else {
        const defaultMethod = await tx.customerPaymentMethod.findFirst({
          where: { customerId, isVerified: true, type: { in: ['bank_account', 'upi'] } },
          orderBy: { createdAt: 'desc' },
        });
        if (!defaultMethod) {
          throw new BadRequestException('Please add a bank account or UPI ID before withdrawing.');
        }
        payoutLabel = `${defaultMethod.title}${defaultMethod.sub ? ` (${defaultMethod.sub})` : ''}`;
      }

      const debited = await tx.customerWallet.updateMany({
        where: { customerId, balance: { gte: amount } },
        data: { balance: { decrement: amount } },
      });
      if (!debited.count) {
        throw new BadRequestException('Insufficient wallet balance.');
      }

      const referenceId = `WD_${crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
      const transaction = await tx.customerTransaction.create({
        data: {
          customerId,
          type: 'withdrawal',
          amount,
          description: `Withdrawal to ${payoutLabel}`,
          paymentSource: payoutLabel,
          referenceId,
          status: 'completed',
        },
      });

      const updatedWallet = await tx.customerWallet.findUnique({ where: { customerId } });
      return {
        success: true,
        message: `₹${amount.toLocaleString('en-IN')} withdrawn to ${payoutLabel}.`,
        balance: updatedWallet?.balance ?? wallet.balance - amount,
        transaction: this.buildTransactionResponse(transaction),
      };
    });
  }
  private buildTransactionResponse(tx: any) {
    return {
      id: tx.id,
      type: tx.type,
      amount: tx.amount,
      description: tx.description,
      paymentSource: tx.paymentSource,
      referenceId: tx.referenceId,
      status: tx.status,
      positive: ['add_money', 'refund', 'escrow_release'].includes(tx.type),
      createdAt: tx.createdAt,
      booking: tx.booking ? {
        id: tx.booking.id,
        activityName: tx.booking.activityName,
        companionName: tx.booking.companionName,
      } : null,
    };
  }
}
