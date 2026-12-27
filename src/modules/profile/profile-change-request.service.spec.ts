import { BadRequestException, ConflictException } from '@nestjs/common';
import { ProfileChangeRequestService } from './profile-change-request.service';

describe('Customer ProfileChangeRequestService', () => {
  const makePrisma = (overrides: Record<string, any> = {}) => {
    const base: Record<string, any> = {
      customer: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cust-1',
          name: 'Avinash Shukla',
          phone: '+919999999999',
          dob: '15/08/1998',
          age: 28,
          gender: 'Male',
          city: 'Indore',
          photoUrl: 'https://cdn.example/old.jpg',
          kycStatus: 'verified',
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      customerProfileChangeRequest: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn(),
        create: jest.fn().mockImplementation(async ({ data }) => ({
          id: 'pcr-1',
          createdAt: new Date(),
          ...data,
        })),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerNotification: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn(async (cb: any) => cb(base)),
    };
    return Object.assign(base, overrides);
  };

  beforeEach(() => {
    delete process.env.ADMIN_API_URL;
    delete process.env.INTERNAL_SERVICE_SECRET;
  });

  it('creates a PENDING_REVIEW request while preserving old approved identity untouched', async () => {
    const prisma = makePrisma();
    const svc = new ProfileChangeRequestService(prisma as any);

    const res = await svc.createRequest('cust-1', {
      name: 'Avinash K Shukla',
      photoUrl: 'https://cdn.example/new.jpg',
      reason: 'Spelling correction',
    });

    expect(res.request.status).toBe('PENDING_REVIEW');
    expect(res.request.requestedFields).toEqual({
      name: 'Avinash K Shukla',
      photoUrl: 'https://cdn.example/new.jpg',
    });
    const prevSnap = (res.request.previousSnapshot ?? {}) as Record<string, any>;
    expect(prevSnap.name).toBe('Avinash Shukla');
    expect(prevSnap.photoUrl).toBe('https://cdn.example/old.jpg');
    expect(res.request.faceMatchStatus).toBe('pending_review');
    expect(prisma.customer.update).not.toHaveBeenCalled();
    expect(prisma.customerNotification.create).toHaveBeenCalled();
  });

  it('blocks duplicate concurrent PENDING_REVIEW requests and underage DOB', async () => {
    const prisma = makePrisma();
    const svc = new ProfileChangeRequestService(prisma as any);

    await expect(
      svc.createRequest('cust-1', { dob: '01/01/2015' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    prisma.customerProfileChangeRequest.findFirst.mockResolvedValueOnce({ id: 'pcr-open' });
    await expect(
      svc.createRequest('cust-1', { name: 'New Name' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('applies approved changes atomically without altering kycStatus, and keeps old identity on reject', async () => {
    const pendingRow = {
      id: 'pcr-1',
      applicantType: 'CUSTOMER',
      applicantId: 'cust-1',
      status: 'PENDING_REVIEW',
      requestedFields: { name: 'Avinash K Shukla', gender: 'Male' },
      previousSnapshot: { name: 'Avinash Shukla' },
      faceMatchStatus: null,
      auditLog: [],
    };
    const prismaApprove = makePrisma();
    prismaApprove.customerProfileChangeRequest.findUnique
      .mockResolvedValueOnce(pendingRow)
      .mockResolvedValueOnce({ ...pendingRow, status: 'APPROVED' });

    const approveSvc = new ProfileChangeRequestService(prismaApprove as any);
    const approved = await approveSvc.applyAdminDecision('pcr-1', {
      status: 'APPROVED',
      reviewedByStaffId: 'staff-1',
      reviewedByName: 'Reviewer',
    });
    expect(approved.status).toBe('APPROVED');
    expect(prismaApprove.customer.update).toHaveBeenCalledWith({
      where: { id: 'cust-1' },
      data: { name: 'Avinash K Shukla', gender: 'Male' },
    });

    const prismaReject = makePrisma();
    prismaReject.customerProfileChangeRequest.findUnique
      .mockResolvedValueOnce(pendingRow)
      .mockResolvedValueOnce({ ...pendingRow, status: 'REJECTED' });
    const rejectSvc = new ProfileChangeRequestService(prismaReject as any);
    const rejected = await rejectSvc.applyAdminDecision('pcr-1', {
      status: 'REJECTED',
      reviewNotes: 'Document mismatch',
    });
    expect(rejected.status).toBe('REJECTED');
    expect(prismaReject.customer.update).not.toHaveBeenCalled();
  });

  it('is idempotent on already-decided requests', async () => {
    const prisma = makePrisma();
    prisma.customerProfileChangeRequest.findUnique.mockResolvedValueOnce({
      id: 'pcr-1',
      status: 'REJECTED',
    });
    const svc = new ProfileChangeRequestService(prisma as any);
    const res = await svc.applyAdminDecision('pcr-1', { status: 'APPROVED' });
    expect(res.alreadyDecided).toBe(true);
    expect(prisma.customer.update).not.toHaveBeenCalled();
  });
});
