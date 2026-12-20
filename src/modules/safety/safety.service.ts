import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { normalizeE164Phone } from '../../common/utils/field-validation.util';

@Injectable()
export class SafetyService {
  private readonly logger = new Logger(SafetyService.name);

  constructor(private prisma: PrismaService) {}

  // ── SOS ───────────────────────────────────────────────────────────────────
  async triggerSOS(customerId: string, sessionId?: string, lat?: number, lng?: number) {
    const sos = await this.prisma.customerSOS.create({
      data: {
        customerId,
        sessionId: sessionId ?? null,
        lat: lat ?? null,
        lng: lng ?? null,
        status: 'active',
      },
    });

    // Get trusted contacts to notify
    const contacts = await this.prisma.customerTrustedContact.findMany({
      where: { customerId },
    });

    const contactCount = contacts.length;

    // Dispatch to Admin S2S SOS Sync for centralized emergency response
    const adminUrl = process.env.ADMIN_API_URL;
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    let adminDispatched = false;

    let resolvedBookingId = sessionId;
    if (sessionId) {
      const ses = await this.prisma.customerSession.findUnique({
        where: { id: sessionId },
        select: { bookingId: true },
      }).catch(() => null);
      if (ses?.bookingId) resolvedBookingId = ses.bookingId;
    }

    if (adminUrl && secret) {
      const abortController = new AbortController();
      const timeout = setTimeout(() => abortController.abort(), 5000);
      try {
        const baseUrl = adminUrl.replace(/\/+$/, '');
        const resp = await fetch(`${baseUrl}/api/internal/sos/sync`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-service-key': secret,
          },
          body: JSON.stringify({
            id: sos.id,
            alertRef: `SOS-CUST-${sos.id.slice(0, 8).toUpperCase()}`,
            userId: customerId,
            userType: 'CUSTOMER',
            bookingId: resolvedBookingId ?? undefined,
            lat,
            lng,
            status: 'active',
          }),
          signal: abortController.signal,
        });
        if (resp.ok) {
          adminDispatched = true;
          this.logger.log(`Admin S2S SOS sync successful for alert ${sos.id}`);
        } else {
          this.logger.warn(`Admin S2S SOS sync returned HTTP ${resp.status}`);
        }
      } catch (err: any) {
        this.logger.warn(`Admin S2S SOS sync failed: ${err.message}`);
      } finally {
        clearTimeout(timeout);
      }
    }

    return {
      message: adminDispatched
        ? 'SOS emergency alert recorded and dispatched to CoBuddy Safety Dispatch.'
        : 'SOS event recorded.',
      sosId: sos.id,
      trustedContactCount: contactCount,
      contactsNotified: false,
      dispatchStatus: adminDispatched ? 'DISPATCHED_TO_ADMIN' : 'RECORDED_LOCAL',
    };
  }

  async resolveSOS(customerId: string, sosId: string) {
    const sos = await this.prisma.customerSOS.findFirst({
      where: { id: sosId, customerId },
    });
    if (!sos) throw new NotFoundException('SOS event not found');

    const updated = await this.prisma.customerSOS.update({
      where: { id: sosId },
      data: { status: 'resolved', resolvedAt: new Date() },
    });

    const adminUrl = process.env.ADMIN_API_URL;
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (adminUrl && secret) {
      fetch(`${adminUrl.replace(/\/+$/, '')}/api/internal/sos/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-service-key': secret,
        },
        body: JSON.stringify({
          id: sos.id,
          alertRef: `SOS-CUST-${sos.id.slice(0, 8).toUpperCase()}`,
          userId: customerId,
          userType: 'CUSTOMER',
          status: 'RESOLVED_FALSE_ALARM',
          note: 'Marked safe by customer',
        }),
        signal: AbortSignal.timeout(12000),
      }).catch(() => {});
    }

    return updated;
  }

  async getSOSHistory(customerId: string) {
    return this.prisma.customerSOS.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
    });
  }

  // ── TRUSTED CONTACTS ──────────────────────────────────────────────────────
  async getTrustedContacts(customerId: string) {
    return this.prisma.customerTrustedContact.findMany({
      where: { customerId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async addTrustedContact(customerId: string, data: { name: string; phone: string; relationship: string }) {
    const normalizedPhone = normalizeE164Phone(data.phone);
    if (!normalizedPhone) {
      throw new BadRequestException('Enter a valid phone number with country code or 10-digit Indian mobile.');
    }
    const [existingContacts, owner] = await Promise.all([
      this.prisma.customerTrustedContact.findMany({ where: { customerId } }),
      this.prisma.customer?.findUnique?.({ where: { id: customerId }, select: { phone: true } }),
    ]);
    if (existingContacts.length >= 3) {
      throw new BadRequestException('You can add up to 3 trusted contacts.');
    }
    if (owner?.phone && normalizeE164Phone(owner.phone) === normalizedPhone) {
      throw new BadRequestException('You cannot add your own phone number as a trusted contact.');
    }
    if (existingContacts.some((c) => normalizeE164Phone(c.phone) === normalizedPhone)) {
      throw new ConflictException('This phone number is already saved as a trusted contact.');
    }
    return this.prisma.customerTrustedContact.create({
      data: {
        customerId,
        name: data.name.trim(),
        phone: normalizedPhone,
        relationship: data.relationship.trim(),
      },
    });
  }

  async updateTrustedContact(
    customerId: string,
    contactId: string,
    data: Partial<{ name: string; phone: string; relationship: string }>,
  ) {
    const contact = await this.prisma.customerTrustedContact.findFirst({
      where: { id: contactId, customerId },
    });
    if (!contact) throw new NotFoundException('Contact not found');

    const updateData: Partial<{ name: string; phone: string; relationship: string }> = {};
    if (data.name !== undefined) updateData.name = data.name.trim();
    if (data.relationship !== undefined) updateData.relationship = data.relationship.trim();
    if (data.phone !== undefined) {
      const normalizedPhone = normalizeE164Phone(data.phone);
      if (!normalizedPhone) {
        throw new BadRequestException('Enter a valid phone number with country code or 10-digit Indian mobile.');
      }
      const [existingContacts, owner] = await Promise.all([
        this.prisma.customerTrustedContact.findMany({ where: { customerId } }),
        this.prisma.customer?.findUnique?.({ where: { id: customerId }, select: { phone: true } }),
      ]);
      if (owner?.phone && normalizeE164Phone(owner.phone) === normalizedPhone) {
        throw new BadRequestException('You cannot add your own phone number as a trusted contact.');
      }
      if (existingContacts.some((c) => c.id !== contactId && normalizeE164Phone(c.phone) === normalizedPhone)) {
        throw new ConflictException('This phone number is already saved as a trusted contact.');
      }
      updateData.phone = normalizedPhone;
    }

    return this.prisma.customerTrustedContact.update({
      where: { id: contactId },
      data: updateData,
    });
  }

  async deleteTrustedContact(customerId: string, contactId: string) {
    const contact = await this.prisma.customerTrustedContact.findFirst({
      where: { id: contactId, customerId },
    });
    if (!contact) throw new NotFoundException('Contact not found');

    await this.prisma.customerTrustedContact.delete({ where: { id: contactId } });
    return { message: 'Contact removed' };
  }

  // ── INCIDENT REPORTS ──────────────────────────────────────────────────────
  async createIncidentReport(
    customerId: string,
    data: {
      companionId?: string;
      bookingId?: string;
      incidentType?: string;
      description: string;
      evidenceUrls?: string[];
    },
  ) {
    let resolvedCompanionId = data.companionId;
    if (!resolvedCompanionId && data.bookingId) {
      const b = await this.prisma.customerBooking.findUnique({
        where: { id: data.bookingId },
        select: { companionId: true },
      }).catch(() => null);
      if (b?.companionId) resolvedCompanionId = b.companionId;
    }

    const report = await this.prisma.customerIncident.create({
      data: {
        customerId,
        companionId: resolvedCompanionId,
        bookingId: data.bookingId,
        incidentType: data.incidentType || 'other',
        description: data.description,
        evidenceUrls: data.evidenceUrls ?? [],
        status: 'submitted',
      },
    });

    // Synchronize the persisted report to Admin only when both server-side
    // settings are present. Never send a built-in key or expose response bodies.
    if (!resolvedCompanionId) {
      this.logger.warn('Admin S2S report sync skipped because the report has no reported-user ID.');
      return report;
    }
    const adminUrl = process.env.ADMIN_API_URL;
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!adminUrl || !secret) {
      this.logger.warn('Admin S2S report sync skipped because required configuration is missing.');
      return report;
    }

    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), 5000);
    try {
      const baseUrl = adminUrl.replace(/\/+$/, '');
      const resp = await fetch(`${baseUrl}/api/internal/reports/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-service-key': secret,
        },
        body: JSON.stringify({
          reporterId: customerId,
          reporterType: 'CUSTOMER',
          reportedUserId: resolvedCompanionId,
          reportedUserType: 'COMPANION',
          categoryCode: (data.incidentType || 'general').toUpperCase(),
          description: data.description,
          evidenceUrls: data.evidenceUrls ?? [],
          bookingId: data.bookingId,
          reportRef: `REP-${report.id.slice(0, 8).toUpperCase()}`,
        }),
        signal: abortController.signal,
      });
      if (!resp.ok) {
        this.logger.warn(`Admin S2S report sync returned HTTP ${resp.status}.`);
      }
    } catch {
      this.logger.warn('Admin S2S report sync failed or timed out.');
    } finally {
      clearTimeout(timeout);
    }

    return report;
  }

  async getIncidentReports(customerId: string) {
    return this.prisma.customerIncident.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
    });
  }
}
