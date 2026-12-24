import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { WalletService } from './wallet.service';
import { PrismaService } from '../../prisma/prisma.service';

describe('WalletService (Booking-Only CoBuddy Credits)', () => {
  let service: WalletService;
  let prisma: PrismaService;
  const origEnv = { ...process.env };

  beforeEach(async () => {
    process.env = { ...origEnv, NODE_ENV: 'test' };
    delete process.env.ALLOW_SIMULATED_PAYMENTS;
    delete process.env.ALLOW_LIVE_CREDIT_REFUNDS;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WalletService,
        {
          provide: PrismaService,
          useValue: {
            customerWallet: {
              findUnique: jest.fn(),
              update: jest.fn(),
              updateMany: jest.fn(),
            },
            customerBooking: {
              findFirst: jest.fn(),
              update: jest.fn(),
            },
            customer: {
              findUnique: jest.fn(),
            },
            customerPaymentMethod: {
              create: jest.fn(),
              findFirst: jest.fn(),
              findMany: jest.fn(),
              updateMany: jest.fn(),
            },
            customerTransaction: {
              findMany: jest.fn(),
              count: jest.fn(),
              create: jest.fn(),
            },
            $transaction: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get<WalletService>(WalletService);
    prisma = module.get<PrismaService>(PrismaService);
  });

  afterAll(() => {
    process.env = origEnv;
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getBalance', () => {
    it('throws NotFoundException if wallet not found', async () => {
      jest.spyOn(prisma.customerWallet, 'findUnique').mockResolvedValue(null);
      await expect(service.getBalance('cust_1')).rejects.toThrow(NotFoundException);
    });

    it('returns separated credit buckets and credits-only flags', async () => {
      jest.spyOn(prisma.customerWallet, 'findUnique').mockResolvedValue({
        id: 'w_1',
        customerId: 'cust_1',
        balance: 850,
        paidCredits: 500,
        promoCredits: 150,
        testCredits: 200,
        pendingRefunds: 50,
        escrowHeld: 0,
        currency: 'INR',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      jest.spyOn(prisma.customer, 'findUnique').mockResolvedValue({
        kycStatus: 'verified',
      } as any);

      const res = await service.getBalance('cust_1');
      expect(res.balance).toBe(850);
      expect(res.paidCredits).toBe(500);
      expect(res.promoCredits).toBe(150);
      expect(res.testCredits).toBe(200);
      expect(res.creditsOnly).toBe(true);
      expect(res.withdrawalsEnabled).toBe(false);
      expect(res.kycStatus).toBe('verified');
      expect(res.kycLimit).toBeNull();
    });
  });

  describe('disabled customer withdrawals & bank linking', () => {
    it('rejects withdrawMoney with ForbiddenException even when simulated payments are enabled', async () => {
      process.env.ALLOW_SIMULATED_PAYMENTS = 'true';
      await expect(service.withdrawMoney('cust_1', { amount: 2000 }))
        .rejects.toThrow(ForbiddenException);
      expect(prisma.customerWallet.findUnique).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('rejects addBankAccount with ForbiddenException in every environment', async () => {
      process.env.ALLOW_SIMULATED_PAYMENTS = 'true';
      await expect(service.addBankAccount('cust_1', {
        accName: 'Test Customer',
        accNumber: '0000000000',
        ifsc: 'TEST0000000',
      })).rejects.toThrow(ForbiddenException);
      expect(prisma.customerPaymentMethod.create).not.toHaveBeenCalled();
    });

    it('rejects bank_account in addPaymentMethod with ForbiddenException', async () => {
      process.env.ALLOW_SIMULATED_PAYMENTS = 'true';
      await expect(service.addPaymentMethod('cust_1', {
        type: 'bank_account',
        title: 'Bank account',
      })).rejects.toThrow(ForbiddenException);
      expect(prisma.customerPaymentMethod.create).not.toHaveBeenCalled();
    });

    it('returns empty array from getWithdrawalMethods', async () => {
      await expect(service.getWithdrawalMethods('cust_1')).resolves.toEqual([]);
    });

    it('still blocks non-bank payment methods without provider tokenization', async () => {
      await expect(service.addPaymentMethod('cust_1', {
        type: 'card',
        title: 'Card ending in 0000',
      })).rejects.toThrow(ServiceUnavailableException);
      expect(prisma.customerPaymentMethod.create).not.toHaveBeenCalled();
    });
  });

  describe('payBookingWithCredits', () => {
    const acceptedBooking = {
      id: 'bk_1',
      customerId: 'cust_1',
      status: 'accepted',
      paymentStatus: 'pending',
      paymentMode: 'test',
      creditPaidAmount: 0,
      totalAmount: 500,
    };

    it('rejects insufficient credit balance without debiting wallet', async () => {
      const tx = {
        customerBooking: { findFirst: jest.fn().mockResolvedValue(acceptedBooking), update: jest.fn() },
        customerWallet: {
          findUnique: jest.fn().mockResolvedValue({ balance: 200, paidCredits: 0, promoCredits: 0, testCredits: 200 }),
          updateMany: jest.fn(),
        },
        customerTransaction: { create: jest.fn() },
      };
      (prisma.$transaction as jest.Mock).mockImplementation(async (cb) => cb(tx));

      await expect(service.payBookingWithCredits('cust_1', 'bk_1', 'test'))
        .rejects.toThrow(BadRequestException);
      expect(tx.customerWallet.updateMany).not.toHaveBeenCalled();
      expect(tx.customerBooking.update).not.toHaveBeenCalled();
    });

    it('blocks using test credits on a live booking', async () => {
      const tx = {
        customerBooking: {
          findFirst: jest.fn().mockResolvedValue({ ...acceptedBooking, paymentMode: 'live' }),
          update: jest.fn(),
        },
        customerWallet: {
          findUnique: jest.fn().mockResolvedValue({ balance: 1000, paidCredits: 0, promoCredits: 0, testCredits: 1000 }),
          updateMany: jest.fn(),
        },
        customerTransaction: { create: jest.fn() },
      };
      (prisma.$transaction as jest.Mock).mockImplementation(async (cb) => cb(tx));

      await expect(service.payBookingWithCredits('cust_1', 'bk_1', 'test'))
        .rejects.toThrow(ForbiddenException);
      expect(tx.customerWallet.updateMany).not.toHaveBeenCalled();
    });

    it('blocks using test credits in production', async () => {
      process.env.NODE_ENV = 'production';
      const tx = {
        customerBooking: { findFirst: jest.fn().mockResolvedValue(acceptedBooking), update: jest.fn() },
        customerWallet: {
          findUnique: jest.fn().mockResolvedValue({ balance: 1000, testCredits: 1000 }),
          updateMany: jest.fn(),
        },
        customerTransaction: { create: jest.fn() },
      };
      (prisma.$transaction as jest.Mock).mockImplementation(async (cb) => cb(tx));

      await expect(service.payBookingWithCredits('cust_1', 'bk_1', 'test'))
        .rejects.toThrow(ForbiddenException);
    });

    it('atomically debits isolated testCredits bucket and tags booking/tx', async () => {
      const tx = {
        customerBooking: {
          findFirst: jest.fn().mockResolvedValue(acceptedBooking),
          update: jest.fn().mockResolvedValue({}),
        },
        customerWallet: {
          findUnique: jest
            .fn()
            .mockResolvedValueOnce({ balance: 1000, paidCredits: 0, promoCredits: 0, testCredits: 1000 })
            .mockResolvedValueOnce({ balance: 500, paidCredits: 0, promoCredits: 0, testCredits: 500 }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        customerTransaction: {
          create: jest.fn().mockImplementation(async ({ data }) => ({ id: 'tx_1', ...data, createdAt: new Date() })),
        },
      };
      (prisma.$transaction as jest.Mock).mockImplementation(async (cb) => cb(tx));

      const res = await service.payBookingWithCredits('cust_1', 'bk_1', 'test');
      expect(res.success).toBe(true);
      expect(res.bucket).toBe('test');
      expect(res.isTestMode).toBe(true);
      expect(res.balance).toBe(500);
      expect(tx.customerWallet.updateMany).toHaveBeenCalledWith({
        where: { customerId: 'cust_1', testCredits: { gte: 500 }, balance: { gte: 500 } },
        data: { testCredits: { decrement: 500 }, balance: { decrement: 500 } },
      });
      expect(tx.customerBooking.update).toHaveBeenCalledWith({
        where: { id: 'bk_1' },
        data: expect.objectContaining({
          status: 'confirmed',
          paymentStatus: 'completed',
          paymentMode: 'test',
          creditPaidAmount: 500,
          creditPaidBucket: 'test',
        }),
      });
    });

    it('rejects paying a booking that is still pending acceptance', async () => {
      const tx = {
        customerBooking: {
          findFirst: jest.fn().mockResolvedValue({ ...acceptedBooking, status: 'pending' }),
        },
      };
      (prisma.$transaction as jest.Mock).mockImplementation(async (cb) => cb(tx));
      await expect(service.payBookingWithCredits('cust_1', 'bk_1', 'test'))
        .rejects.toThrow(BadRequestException);
    });

    it('syncs confirmed credit payment downstream to Companion and Admin with test isolation flag', async () => {
      const companionClient = {
        syncBookingToAdmin: jest.fn().mockResolvedValue(true),
        syncBookingPaymentStatus: jest.fn().mockResolvedValue(true),
      };
      const syncedService = new WalletService(prisma, companionClient as any);
      const tx = {
        customerBooking: {
          findFirst: jest.fn().mockResolvedValue({
            ...acceptedBooking,
            bookingRef: 'CB-CRED1',
            companionId: 'comp_1',
            companionName: 'QA Buddy',
            activityName: 'Coffee',
            venueName: 'Cafe',
            date: new Date('2027-01-10T10:00:00.000Z'),
            durationHours: 1,
            platformFee: 50,
            baseTotal: 450,
          }),
          update: jest.fn().mockResolvedValue({}),
        },
        customerWallet: {
          findUnique: jest
            .fn()
            .mockResolvedValueOnce({ balance: 1000, paidCredits: 0, promoCredits: 0, testCredits: 1000 })
            .mockResolvedValueOnce({ balance: 500, paidCredits: 0, promoCredits: 0, testCredits: 500 }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        customerTransaction: {
          create: jest.fn().mockImplementation(async ({ data }) => ({ id: 'tx_sync', ...data, createdAt: new Date() })),
        },
      };
      (prisma.$transaction as jest.Mock).mockImplementation(async (cb) => cb(tx));

      await syncedService.payBookingWithCredits('cust_1', 'bk_1', 'test');
      expect(companionClient.syncBookingPaymentStatus).toHaveBeenCalledWith('bk_1', 'paid');
      expect(companionClient.syncBookingToAdmin).toHaveBeenCalledWith(
        expect.objectContaining({
          bookingId: 'bk_1',
          status: 'confirmed',
          paymentStatus: 'completed',
          cancelReason: '[TEST_MODE_NO_REAL_CHARGE]',
        }),
      );
    });
  });

  it('checks payment-method ownership before changing any customer default', async () => {
    const tx = {
      customerPaymentMethod: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn(),
      },
    };
    (prisma.$transaction as jest.Mock).mockImplementation(async (callback) => callback(tx));

    await expect(service.setDefaultPaymentMethod('customer-a', 'customer-b-method'))
      .rejects.toThrow(NotFoundException);
    expect(tx.customerPaymentMethod.findFirst).toHaveBeenCalledWith({
      where: { id: 'customer-b-method', customerId: 'customer-a', isVerified: true },
      select: { id: true },
    });
    expect(tx.customerPaymentMethod.updateMany).not.toHaveBeenCalled();
  });
});
