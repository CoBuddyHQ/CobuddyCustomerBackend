import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Logger,
  Inject,
  forwardRef,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ChatGateway } from './chat.gateway';
import { CompanionClientService } from '../companion-client/companion-client.service';
import { FcmService } from '../notifications/fcm.service';

import { resolveConfiguredIceServers } from './call-ice.util';
import { filterChatMessage } from './chat-filter.util';

export interface ParticipantIdentity {
  role: 'customer' | 'companion' | 'staff';
  id: string;
  name?: string;
}

export interface SendMessagePayload {
  text?: string;
  attachmentUrl?: string;
  attachmentType?: string;
  clientMessageId?: string;
}

function formatClientMessage(msg: any) {
  if (!msg) return msg;
  if (msg.isDeleted) {
    return {
      ...msg,
      text: 'This message was unsent',
      attachmentUrl: null,
      attachmentType: null,
      isDeleted: true,
      status: 'deleted',
    };
  }
  const status = msg.readAt || msg.isRead ? 'read' : msg.deliveredAt ? 'delivered' : 'sent';
  return {
    ...msg,
    status,
  };
}

const ACTIVE_PAID_BOOKING_STATUSES = new Set([
  'confirmed',
  'in_progress',
  'extending',
  'checked_in',
]);
const TERMINAL_BOOKING_STATUSES = new Set([
  'completed',
  'cancelled',
  'expired',
  'declined',
  'no_show',
  'disputed',
  'refunded',
]);
const ALLOWED_LOCKED_CALL_EVENTS = new Set([
  'call_end',
  'call_cancel',
  'call_decline',
  'call_busy',
  'call_missed',
  'call_expired',
]);

export interface CommunicationEligibility {
  canMessage: boolean;
  canCall: boolean;
  status: 'active' | 'locked_unpaid' | 'read_only' | 'closed';
  lockReason: string | null;
}

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);
  private readonly inFlightClientMessages = new Map<string, Promise<any>>();
  private readonly pendingInboundCalls = new Map<string, { signal: any; expiresAt: number }>();
  private readonly relayAckByMessageId = new Map<
    string,
    { status: 'relayed' | 'failed'; attempts: number; lastAttemptAt: string; lastError?: string; expiresAt: number }
  >();
  private static readonly MAX_RELAY_ACK_ENTRIES = 2000;
  private static readonly RELAY_ACK_TTL_MS = 30 * 60 * 1000;

  private recordRelayAck(
    messageId: string,
    entry: { status: 'relayed' | 'failed'; attempts: number; lastAttemptAt: string; lastError?: string },
  ) {
    const now = Date.now();
    for (const [key, val] of this.relayAckByMessageId.entries()) {
      if (val.expiresAt <= now) this.relayAckByMessageId.delete(key);
    }
    this.relayAckByMessageId.delete(messageId);
    this.relayAckByMessageId.set(messageId, {
      ...entry,
      expiresAt: now + ChatService.RELAY_ACK_TTL_MS,
    });
    while (this.relayAckByMessageId.size > ChatService.MAX_RELAY_ACK_ENTRIES) {
      const oldest = this.relayAckByMessageId.keys().next().value;
      if (oldest === undefined) break;
      this.relayAckByMessageId.delete(oldest);
    }
  }

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => ChatGateway))
    private readonly chatGateway: ChatGateway,
    @Inject(forwardRef(() => CompanionClientService))
    private readonly companionClient?: CompanionClientService,
    @Optional() private readonly fcmService?: FcmService,
  ) {}

  // ── Helper: Authoritative server-side booking/payment communication gate ───
  async resolveCommunicationEligibility(conv: any): Promise<CommunicationEligibility> {
    if (!conv) {
      return {
        canMessage: false,
        canCall: false,
        status: 'closed',
        lockReason: 'Conversation not found.',
      };
    }
    if (conv.isConcierge) {
      return { canMessage: true, canCall: false, status: 'active', lockReason: null };
    }
    if (!conv.bookingId) {
      return {
        canMessage: false,
        canCall: false,
        status: 'read_only',
        lockReason: 'Messaging and calling are only available on paid booking conversations.',
      };
    }
    if (conv.status === 'read_only') {
      return {
        canMessage: false,
        canCall: false,
        status: 'read_only',
        lockReason: 'This booking session has ended. Chat and call history are read-only.',
      };
    }
    if (conv.status === 'closed') {
      return {
        canMessage: false,
        canCall: false,
        status: 'closed',
        lockReason: 'This booking is closed. Messaging and calling are disabled.',
      };
    }

    const booking = await this.prisma.customerBooking.findUnique({
      where: { id: conv.bookingId },
      select: {
        id: true,
        status: true,
        paymentStatus: true,
        customerId: true,
        companionId: true,
      },
    });
    if (!booking) {
      return {
        canMessage: false,
        canCall: false,
        status: 'closed',
        lockReason: 'Linked booking was not found.',
      };
    }

    const bookingStatus = String(booking.status || '').toLowerCase();
    const paymentStatus = String(booking.paymentStatus || '').toLowerCase();

    if (TERMINAL_BOOKING_STATUSES.has(bookingStatus) || paymentStatus === 'refunded') {
      return {
        canMessage: false,
        canCall: false,
        status: bookingStatus === 'completed' ? 'read_only' : 'closed',
        lockReason: 'This booking has ended. Chat and call history are read-only.',
      };
    }

    if (!ACTIVE_PAID_BOOKING_STATUSES.has(bookingStatus) || paymentStatus !== 'completed') {
      return {
        canMessage: false,
        canCall: false,
        status: 'locked_unpaid',
        lockReason: 'Chat and voice calling unlock after companion acceptance and verified payment.',
      };
    }

    if (booking.companionId && booking.customerId && this.prisma.customerBlock?.findFirst) {
      const isBlocked = await this.prisma.customerBlock.findFirst({
        where: {
          OR: [
            { blockerId: booking.customerId, blockedId: booking.companionId },
            { blockerId: booking.companionId, blockedId: booking.customerId },
          ],
        },
      });
      if (isBlocked) {
        return {
          canMessage: false,
          canCall: false,
          status: 'closed',
          lockReason: 'Messaging and calling are disabled because a participant is blocked.',
        };
      }
    }

    return { canMessage: true, canCall: true, status: 'active', lockReason: null };
  }

  // ── Helper: Format conversation for client output ──────────────────────────
  public formatConversation(
    conv: any,
    viewerRole: 'customer' | 'companion' | 'staff',
    eligibility?: CommunicationEligibility,
  ) {
    const isCompanion = viewerRole === 'companion';
    const otherParticipantId = isCompanion ? conv.customerId : conv.companionId;
    const rawStatus = eligibility?.status || conv.status || 'active';
    const canMessage = eligibility ? eligibility.canMessage : rawStatus === 'active';
    const canCall = eligibility
      ? eligibility.canCall
      : !conv.isConcierge && rawStatus === 'active' && Boolean(conv.bookingId);
    // Never advertise a fake "Online Now" dot for support/concierge or closed/read-only chats.
    const isOnline =
      !conv.isConcierge && canMessage && otherParticipantId
        ? Boolean(this.chatGateway.isUserOnline(otherParticipantId))
        : false;

    return {
      id: conv.id,
      conversationId: conv.id,
      type: conv.isConcierge ? 'concierge' : 'companion',
      bookingId: conv.bookingId,
      status: rawStatus,
      canMessage,
      canCall,
      isPast: !conv.isConcierge && (rawStatus === 'read_only' || rawStatus === 'closed'),
      lockReason: eligibility?.lockReason || null,
      displayName: isCompanion
        ? conv.customerName || 'Customer'
        : conv.isConcierge
        ? 'CoBuddy Support'
        : conv.companionName || 'Companion',
      avatar: isCompanion ? conv.customerAvatar : conv.companionAvatar,
      activity: conv.activityName || 'Meetup Experience',
      activityName: conv.activityName || 'Meetup Experience',
      lastMessage: conv.lastMessage || 'Tap to view chat',
      lastMessageAt: conv.lastMessageAt || conv.createdAt,
      unreadCount: isCompanion ? conv.companionUnreadCount : conv.customerUnreadCount,
      customerLastReadAt: conv.customerLastReadAt || null,
      companionLastReadAt: conv.companionLastReadAt || null,
      customerLastDeliveredAt: conv.customerLastDeliveredAt || null,
      companionLastDeliveredAt: conv.companionLastDeliveredAt || null,
      isOnline,
      createdAt: conv.createdAt,
    };
  }

  // ── 1. Create or Get Unique Conversation for a Paid Booking ────────────────
  async getOrCreateBookingConversation(customerId: string, bookingId: string) {
    if (!bookingId) {
      throw new BadRequestException('Booking ID is required.');
    }

    const booking = await this.prisma.customerBooking.findUnique({
      where: { id: bookingId },
      include: { customer: true },
    });

    if (!booking) {
      throw new NotFoundException(`Booking with ID ${bookingId} not found.`);
    }

    if (booking.customerId !== customerId) {
      this.logger.warn(`Unauthorized booking chat access: Customer ${customerId} for booking ${bookingId}`);
      throw new ForbiddenException('You are not authorized to access this booking conversation.');
    }

    const bookingStatus = String(booking.status || '').toLowerCase();
    const paymentStatus = String(booking.paymentStatus || '').toLowerCase();
    const isTerminal = TERMINAL_BOOKING_STATUSES.has(bookingStatus) || paymentStatus === 'refunded';
    const isPaidActive =
      ACTIVE_PAID_BOOKING_STATUSES.has(bookingStatus) && paymentStatus === 'completed';

    let conv = await this.prisma.customerConversation.findUnique({
      where: { bookingId },
    });

    // Never create a booking chat before companion acceptance AND verified captured payment.
    if (!conv && !isPaidActive) {
      throw new BadRequestException(
        'Chat and voice calling unlock automatically after companion acceptance and verified payment.',
      );
    }

    const companionId = booking.companionId;
    let companionName = booking.companionName;
    let companionAvatar: string | null = null;

    if (companionId && this.companionClient) {
      try {
        const comp = await this.companionClient.getCompanionById(companionId);
        if (!companionName) companionName = comp?.displayName || comp?.name || 'Companion';
        companionAvatar = comp?.photoUrl || comp?.avatar || null;
      } catch {
        if (!companionName) companionName = 'Companion';
      }
    } else if (!companionName) {
      companionName = 'Companion';
    }

    const customerName = booking.customer?.name || 'Customer';
    const customerAvatar = booking.customer?.photoUrl || null;
    const activityName = booking.activityName || (booking as any).activityType || 'Meetup Experience';

    let convStatus: 'active' | 'read_only' | 'closed' = 'active';
    if (bookingStatus === 'completed') {
      convStatus = 'read_only';
    } else if (isTerminal) {
      convStatus = 'closed';
    } else if (!isPaidActive) {
      convStatus = 'read_only';
    }

    if (!conv) {
      conv = await this.prisma.customerConversation.create({
        data: {
          customerId,
          companionId,
          bookingId,
          isConcierge: false,
          status: convStatus,
          companionName: companionName || 'Companion',
          companionAvatar,
          customerName,
          customerAvatar,
          activityName,
        },
      });
      this.logger.log(`Created unique conversation ${conv.id} for paid booking ${bookingId}`);
    } else {
      conv = await this.prisma.customerConversation.update({
        where: { id: conv.id },
        data: {
          status: convStatus,
          companionName: companionName || conv.companionName,
          companionAvatar: companionAvatar || conv.companionAvatar,
          customerName: customerName || conv.customerName,
          customerAvatar: customerAvatar || conv.customerAvatar,
          activityName: activityName || conv.activityName,
        },
      });
    }

    const eligibility = await this.resolveCommunicationEligibility(conv);
    return this.formatConversation(conv, 'customer', eligibility);
  }

  // ── Update Conversation Status by Booking ID (emits lock + call termination) ─
  async updateBookingConversationStatus(bookingId: string, status: 'active' | 'read_only' | 'closed') {
    if (!bookingId) return null;
    try {
      const conv = await this.prisma.customerConversation.findUnique({
        where: { bookingId },
      });
      if (!conv) return null;
      const updated = await this.prisma.customerConversation.update({
        where: { id: conv.id },
        data: { status },
      });
      if (status === 'read_only' || status === 'closed') {
        const lockPayload = {
          conversationId: conv.id,
          bookingId,
          status,
          canMessage: false,
          canCall: false,
          lockReason: 'This booking has ended. Chat and call history are read-only.',
          timestamp: new Date().toISOString(),
        };
        this.chatGateway.broadcastConversationLocked?.(conv.id, lockPayload);
        // Immediately end any ringing/pending call for both sides.
        if (conv.customerId) {
          this.pendingInboundCalls.delete(conv.customerId);
          this.chatGateway.emitCallSignalToUser(conv.customerId, {
            event: 'call_end',
            reason: 'booking_ended',
            bookingId,
            conversationId: conv.id,
            timestamp: lockPayload.timestamp,
          });
        }
        if (conv.companionId) {
          void this.relayChatEventToCompanionBackend(conv, 'conversation_locked', lockPayload).catch(() => {});
        }
      }
      this.logger.log(`Updated conversation ${conv.id} status to ${status} for booking ${bookingId}`);
      return updated;
    } catch (err: any) {
      this.logger.warn(`Could not update conversation status for booking ${bookingId}: ${err.message}`);
      return null;
    }
  }

  // ── 2. Strict Booking-Scoped Companion Conversation (no direct fallback) ───
  async getOrCreateCompanionConversation(customerId: string, _companionId: string, bookingId?: string) {
    if (!bookingId || !String(bookingId).trim()) {
      throw new BadRequestException(
        'A confirmed, paid bookingId is required to open a companion conversation.',
      );
    }
    return this.getOrCreateBookingConversation(customerId, String(bookingId).trim());
  }

  // ── 3. Concierge Support Chat ──────────────────────────────────────────────
  async getOrCreateConciergeConversation(customerId: string) {
    let conv = await this.prisma.customerConversation.findFirst({
      where: { customerId, isConcierge: true },
    });

    if (!conv) {
      conv = await this.prisma.customerConversation.create({
        data: {
          customerId,
          isConcierge: true,
          status: 'active',
          companionName: 'CoBuddy Support Concierge',
          customerName: 'Customer',
          activityName: 'Concierge Support',
          lastMessage: 'Welcome to CoBuddy Support Concierge! How can we assist you today?',
          lastMessageAt: new Date(),
        },
      });

      await this.prisma.customerMessage.create({
        data: {
          conversationId: conv.id,
          senderType: 'concierge',
          senderId: 'concierge-system',
          senderName: 'CoBuddy Support',
          text: 'Welcome to CoBuddy Support Concierge! How can we assist you today?',
        },
      });
    }

    return this.formatConversation(conv, 'customer');
  }

  // ── 4. List Customer Conversations with Authoritative Eligibility ──────────
  async listConversations(customerId: string, search?: string) {
    // Keep personal booking threads separate from Concierge/Support threads.
    const where: any = { customerId, isConcierge: false };
    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { companionName: { contains: q, mode: 'insensitive' } },
        { activityName: { contains: q, mode: 'insensitive' } },
        { bookingId: { contains: q, mode: 'insensitive' } },
        { lastMessage: { contains: q, mode: 'insensitive' } },
      ];
    }

    const conversations = await this.prisma.customerConversation.findMany({
      where,
      orderBy: { lastMessageAt: 'desc' },
    });

    return Promise.all(
      conversations.map(async (c) => {
        const eligibility = await this.resolveCommunicationEligibility(c);
        return this.formatConversation(c, 'customer', eligibility);
      }),
    );
  }

  // ── 5. Get Messages with Cursor/Page Pagination and Participant Check ───────
  async getMessages(
    participant: ParticipantIdentity,
    conversationId: string,
    page = 1,
    limit = 50,
  ) {
    let conv = await this.prisma.customerConversation.findUnique({
      where: { id: conversationId },
    });

    if (!conv && conversationId) {
      conv = await this.prisma.customerConversation.findUnique({
        where: { bookingId: conversationId },
      });
    }

    if (!conv) {
      throw new NotFoundException('Conversation not found');
    }

    // Verify participant authorization
    if (participant.role === 'customer' && conv.customerId !== participant.id) {
      throw new ForbiddenException('You do not have access to this conversation.');
    }
    if (participant.role === 'companion' && conv.companionId !== participant.id) {
      throw new ForbiddenException('You do not have access to this conversation.');
    }

    const resolvedConvId = conv.id;
    const skip = (Math.max(1, page) - 1) * limit;
    const [messages, total] = await Promise.all([
      this.prisma.customerMessage.findMany({
        where: { conversationId: resolvedConvId },
        orderBy: { createdAt: 'asc' },
        skip,
        take: limit,
      }),
      this.prisma.customerMessage.count({ where: { conversationId: resolvedConvId } }),
    ]);

    // Mark unread / undelivered messages as read when fetching inside active chat (only if needed)
    const now = new Date();
    if (participant.role === 'customer') {
      const hadUnread = (conv.customerUnreadCount ?? 0) > 0 || (conv.unreadCount ?? 0) > 0;
      if (hadUnread) {
        await Promise.all([
          this.prisma.customerConversation.update({
            where: { id: resolvedConvId },
            data: {
              customerUnreadCount: 0,
              unreadCount: 0,
              customerLastReadAt: now,
              customerLastDeliveredAt: now,
            },
          }),
          this.prisma.customerMessage
            .updateMany({
              where: {
                conversationId: resolvedConvId,
                senderType: { not: 'customer' },
                readAt: null,
              },
              data: { isRead: true, readAt: now, deliveredAt: now },
            })
            .catch(() => {}),
        ]);
        this.chatGateway.broadcastReadReceipt(resolvedConvId, participant.id, 'customer', now.toISOString());
        if (conv.companionId) {
          this.relayChatEventToCompanionBackend(conv, 'messages_read', {
            conversationId: resolvedConvId,
            bookingId: conv.bookingId,
            userId: participant.id,
            role: 'customer',
            readAt: now.toISOString(),
          }).catch(() => {});
        }
      }
    } else if (participant.role === 'companion') {
      const hadUnread = (conv.companionUnreadCount ?? 0) > 0;
      if (hadUnread) {
        await Promise.all([
          this.prisma.customerConversation.update({
            where: { id: resolvedConvId },
            data: {
              companionUnreadCount: 0,
              companionLastReadAt: now,
              companionLastDeliveredAt: now,
            },
          }),
          this.prisma.customerMessage
            .updateMany({
              where: {
                conversationId: resolvedConvId,
                senderType: { not: 'companion' },
                readAt: null,
              },
              data: { isRead: true, readAt: now, deliveredAt: now },
            })
            .catch(() => {}),
        ]);
        this.chatGateway.broadcastReadReceipt(resolvedConvId, participant.id, 'companion', now.toISOString());
      }
    }

    const eligibility = await this.resolveCommunicationEligibility(conv);
    return {
      conversation: this.formatConversation(conv, participant.role, eligibility),
      data: messages.map((m) => formatClientMessage(m)),
      total,
      page,
      limit,
    };
  }

  // ── 6. Send Message with DB Transaction, Idempotency & Validation ──────────
  async sendMessage(
    sender: ParticipantIdentity,
    conversationId: string,
    payload: SendMessagePayload,
  ) {
    let text = payload.text?.trim();
    const attachmentUrl = payload.attachmentUrl?.trim();

    if (!text && !attachmentUrl) {
      throw new BadRequestException('Message must contain either text or an attachment.');
    }

    if (text) {
      const filterResult = filterChatMessage(text);
      if (!filterResult.allowed) {
        this.logger.warn(
          `[ChatFilter] Blocked message in conversation ${conversationId} (reasons=${filterResult.reasons.join(',')})`,
        );
        throw new BadRequestException(
          filterResult.blockMessage || 'This message violates CoBuddy safety guidelines.',
        );
      }
      if (filterResult.masked) {
        this.logger.log(
          `[ChatFilter] Masked sensitive content in conversation ${conversationId} (reasons=${filterResult.reasons.join(',')})`,
        );
        text = filterResult.sanitizedText;
      }
    }

    // Validate attachment URL to prevent injection of malicious schemes
    if (attachmentUrl) {
      const isAllowed =
        attachmentUrl.startsWith('http://') ||
        attachmentUrl.startsWith('https://') ||
        attachmentUrl.startsWith('/api/v1/uploads/') ||
        attachmentUrl.startsWith('/uploads/');
      if (!isAllowed) {
        throw new BadRequestException('Invalid attachment URL scheme.');
      }
    }

    let conv = await this.prisma.customerConversation.findUnique({
      where: { id: conversationId },
    });

    if (!conv && conversationId) {
      conv = await this.prisma.customerConversation.findUnique({
        where: { bookingId: conversationId },
      });
    }

    if (!conv) {
      throw new NotFoundException('Conversation not found');
    }

    // Verify sender authorization
    if (sender.role === 'customer' && conv.customerId !== sender.id) {
      throw new ForbiddenException('You are not authorized to send messages in this conversation.');
    }
    if (sender.role === 'companion' && conv.companionId !== sender.id) {
      throw new ForbiddenException('You are not authorized to send messages in this conversation.');
    }

    // Authoritative live booking/payment/block check (staff replies on concierge remain allowed)
    if (sender.role !== 'staff') {
      const eligibility = await this.resolveCommunicationEligibility(conv);
      if (!eligibility.canMessage) {
        throw new BadRequestException(
          eligibility.lockReason || 'Messaging is currently unavailable for this booking.',
        );
      }
    }

    // Block checks
    if (conv.companionId && conv.customerId) {
      const isBlocked = await this.prisma.customerBlock.findFirst({
        where: {
          OR: [
            { blockerId: conv.customerId, blockedId: conv.companionId },
            { blockerId: conv.companionId, blockedId: conv.customerId },
          ],
        },
      });
      if (isBlocked) {
        throw new BadRequestException('Cannot send messages to a blocked participant.');
      }
    }

    const resolvedConvId = conv.id;
    const cleanClientId = payload.clientMessageId?.trim() || undefined;
    const inFlightKey = cleanClientId ? `${resolvedConvId}:${cleanClientId}` : null;

    if (inFlightKey && this.inFlightClientMessages.has(inFlightKey)) {
      return this.inFlightClientMessages.get(inFlightKey)!;
    }

    const executePersist = async () => {
      // clientMessageId Idempotency: Return existing message if client retries
      if (cleanClientId) {
        const existing = await this.prisma.customerMessage.findFirst({
          where: {
            conversationId: resolvedConvId,
            clientMessageId: cleanClientId,
          },
        });
        if (existing) {
          return existing;
        }
      }

      // Guard against rapid duplicate double-taps (same sender + content within 2 seconds)
      const latest = await this.prisma.customerMessage.findFirst({
        where: { conversationId: resolvedConvId },
        orderBy: { createdAt: 'desc' },
      });
      if (
        latest &&
        latest.senderId === sender.id &&
        latest.senderType === sender.role &&
        (latest.text || '') === (text || '') &&
        (latest.attachmentUrl || '') === (attachmentUrl || '') &&
        latest.createdAt &&
        Date.now() - new Date(latest.createdAt).getTime() < 2000
      ) {
        return latest;
      }

      const senderName =
        sender.name ||
        (sender.role === 'customer'
          ? conv.customerName || 'Customer'
          : sender.role === 'companion'
          ? conv.companionName || 'Companion'
          : 'CoBuddy Support');

      const previewLabel =
        attachmentUrl && (!text || text === '[Attachment]')
          ? payload.attachmentType === 'video'
            ? '🎥 Video'
            : '📷 Photo'
          : text || '[Attachment]';

      // Atomic DB persistence
      const [message] = await this.prisma.$transaction([
        this.prisma.customerMessage.create({
          data: {
            conversationId: resolvedConvId,
            clientMessageId: cleanClientId || null,
            senderType: sender.role,
            senderId: sender.id,
            senderName,
            text: text || null,
            attachmentUrl: attachmentUrl || null,
            attachmentType: payload.attachmentType || null,
          },
        }),
        this.prisma.customerConversation.update({
          where: { id: resolvedConvId },
          data: {
            lastMessage: previewLabel,
            lastMessageAt: new Date(),
            customerUnreadCount: sender.role !== 'customer' ? { increment: 1 } : undefined,
            companionUnreadCount: sender.role !== 'companion' ? { increment: 1 } : undefined,
            unreadCount: sender.role !== 'customer' ? { increment: 1 } : 0,
          },
        }),
      ]);

      const formattedMessage = formatClientMessage(message);

      // 1. Broadcast to conversation room AND recipient user room (enables background delivery acks)
      const recipientUserId = sender.role === 'customer' ? conv.companionId : conv.customerId;
      this.chatGateway.broadcastNewMessage(resolvedConvId, formattedMessage, recipientUserId);

      // 2. Relay or sync depending on conversation type
      let relayStatus: 'relayed' | 'failed' | 'not_applicable' = 'not_applicable';
      let relayAttempts = 0;
      if (conv.isConcierge) {
        this.syncConciergeMessageToSupport(conv, sender, previewLabel).catch((err) => {
          this.logger.warn(`Failed to sync concierge message to Admin: ${err.message}`);
        });
      } else if (sender.role !== 'companion' && conv.companionId) {
        try {
          const ack = await this.relayToCompanionBackend(conv, formattedMessage);
          relayStatus = 'relayed';
          relayAttempts = ack.attempts;
        } catch (err: any) {
          relayStatus = 'failed';
          relayAttempts = this.relayAckByMessageId.get(formattedMessage.id)?.attempts ?? 0;
          this.logger.warn(
            `Message ${formattedMessage.id} saved, but Companion relay failed: ${err?.message || 'unknown error'}`,
          );
        }
      }

      // 3. Dispatch offline in-app notification if recipient is offline
      this.dispatchOfflineNotification(conv, sender, previewLabel).catch(() => {});

      return {
        ...formattedMessage,
        relayStatus,
        relayRetryable: relayStatus === 'failed',
        relayAttempts,
      };
    };

    const promise = executePersist();
    if (inFlightKey) {
      this.inFlightClientMessages.set(inFlightKey, promise);
    }
    try {
      return await promise;
    } finally {
      if (inFlightKey) {
        this.inFlightClientMessages.delete(inFlightKey);
      }
    }
  }

  // ── 7. Mark Conversation Delivered / Read / Edit / Unsend ─────────────────
  async markAsDelivered(participant: ParticipantIdentity, conversationId: string, messageIds?: string[]) {
    const conv = await this.prisma.customerConversation.findFirst({
      where: { OR: [{ id: conversationId }, { bookingId: conversationId }] },
    });
    if (!conv) throw new NotFoundException('Conversation not found');
    if (participant.role === 'customer' && conv.customerId !== participant.id) throw new ForbiddenException();
    if (participant.role === 'companion' && conv.companionId !== participant.id) throw new ForbiddenException();

    const now = new Date();
    const senderNot = participant.role === 'customer' ? 'customer' : 'companion';
    await Promise.all([
      this.prisma.customerConversation.update({
        where: { id: conv.id },
        data:
          participant.role === 'customer'
            ? { customerLastDeliveredAt: now }
            : { companionLastDeliveredAt: now },
      }),
      this.prisma.customerMessage
        .updateMany({
          where: {
            conversationId: conv.id,
            senderType: { not: senderNot },
            deliveredAt: null,
            ...(Array.isArray(messageIds) && messageIds.length > 0 ? { id: { in: messageIds } } : {}),
          },
          data: { deliveredAt: now },
        })
        .catch(() => {}),
    ]);

    const deliveredAt = now.toISOString();
    const payload = {
      conversationId: conv.id,
      bookingId: conv.bookingId,
      userId: participant.id,
      role: participant.role,
      deliveredAt,
      messageIds: messageIds || null,
    };
    this.chatGateway.broadcastDeliveryReceipt(conv.id, payload, conv.customerId);
    if (participant.role === 'customer' && conv.companionId) {
      this.relayChatEventToCompanionBackend(conv, 'message_delivered', payload).catch(() => {});
    }
    return { success: true, conversationId: conv.id, deliveredAt };
  }

  async markAsRead(participant: ParticipantIdentity, conversationId: string) {
    const conv = await this.prisma.customerConversation.findFirst({
      where: { OR: [{ id: conversationId }, { bookingId: conversationId }] },
    });
    if (!conv) throw new NotFoundException('Conversation not found');

    const now = new Date();
    if (participant.role === 'customer') {
      if (conv.customerId !== participant.id) throw new ForbiddenException();
      await Promise.all([
        this.prisma.customerConversation.update({
          where: { id: conv.id },
          data: {
            customerUnreadCount: 0,
            unreadCount: 0,
            customerLastReadAt: now,
            customerLastDeliveredAt: now,
          },
        }),
        this.prisma.customerMessage
          .updateMany({
            where: {
              conversationId: conv.id,
              senderType: { not: 'customer' },
              readAt: null,
            },
            data: { isRead: true, readAt: now, deliveredAt: now },
          })
          .catch(() => {}),
      ]);
    } else if (participant.role === 'companion') {
      if (conv.companionId !== participant.id) throw new ForbiddenException();
      await Promise.all([
        this.prisma.customerConversation.update({
          where: { id: conv.id },
          data: {
            companionUnreadCount: 0,
            companionLastReadAt: now,
            companionLastDeliveredAt: now,
          },
        }),
        this.prisma.customerMessage
          .updateMany({
            where: {
              conversationId: conv.id,
              senderType: { not: 'companion' },
              readAt: null,
            },
            data: { isRead: true, readAt: now, deliveredAt: now },
          })
          .catch(() => {}),
      ]);
    }

    const readAt = now.toISOString();
    this.chatGateway.broadcastReadReceipt(conv.id, participant.id, participant.role, readAt);
    if (participant.role === 'customer' && conv.companionId) {
      this.relayChatEventToCompanionBackend(conv, 'messages_read', {
        conversationId: conv.id,
        bookingId: conv.bookingId,
        userId: participant.id,
        role: participant.role,
        readAt,
      }).catch(() => {});
    }
    return { success: true, conversationId: conv.id, readAt };
  }

  async editMessage(
    sender: ParticipantIdentity,
    conversationId: string,
    messageId: string,
    text: string,
  ) {
    let cleanText = String(text || '').trim();
    if (!cleanText) {
      throw new BadRequestException('Message text cannot be empty.');
    }
    const conv = await this.prisma.customerConversation.findFirst({
      where: { OR: [{ id: conversationId }, { bookingId: conversationId }] },
    });
    if (!conv) throw new NotFoundException('Conversation not found');
    if (sender.role === 'customer' && conv.customerId !== sender.id) throw new ForbiddenException();
    if (sender.role === 'companion' && conv.companionId !== sender.id) throw new ForbiddenException();
    const eligibility = await this.resolveCommunicationEligibility(conv);
    if (!eligibility.canMessage) {
      throw new BadRequestException(eligibility.lockReason || 'Cannot edit messages in a closed conversation.');
    }

    // Apply the exact same safety/contact filter on edits as on new messages
    const filterResult = filterChatMessage(cleanText);
    if (!filterResult.allowed) {
      throw new BadRequestException(
        filterResult.blockMessage || 'This message violates CoBuddy safety guidelines.',
      );
    }
    if (filterResult.masked) {
      cleanText = filterResult.sanitizedText;
    }

    const message = await this.prisma.customerMessage.findFirst({
      where: {
        conversationId: conv.id,
        OR: [{ id: messageId }, { clientMessageId: messageId }],
      },
    });
    if (!message) throw new NotFoundException('Message not found');
    if (message.senderId !== sender.id || message.senderType !== sender.role) {
      throw new ForbiddenException('You can only edit your own messages.');
    }
    if (message.isDeleted) {
      throw new BadRequestException('Cannot edit an unsent message.');
    }
    if (Date.now() - new Date(message.createdAt).getTime() > 15 * 60 * 1000) {
      throw new BadRequestException('Messages can only be edited within 15 minutes of sending.');
    }

    const updated = await this.prisma.customerMessage.update({
      where: { id: message.id },
      data: { text: cleanText, editedAt: new Date() },
    });

    await this.recomputeLastMessage(conv.id);
    const formatted = formatClientMessage(updated);
    this.chatGateway.broadcastMessageEdited(conv.id, formatted);
    if (conv.companionId) {
      this.relayChatEventToCompanionBackend(conv, 'message_edited', {
        conversationId: conv.id,
        bookingId: conv.bookingId,
        message: formatted,
      }).catch(() => {});
    }
    return formatted;
  }

  async deleteMessage(
    sender: ParticipantIdentity,
    conversationId: string,
    messageId: string,
  ) {
    const conv = await this.prisma.customerConversation.findFirst({
      where: { OR: [{ id: conversationId }, { bookingId: conversationId }] },
    });
    if (!conv) throw new NotFoundException('Conversation not found');
    if (sender.role === 'customer' && conv.customerId !== sender.id) throw new ForbiddenException();
    if (sender.role === 'companion' && conv.companionId !== sender.id) throw new ForbiddenException();
    const eligibility = await this.resolveCommunicationEligibility(conv);
    if (!eligibility.canMessage) {
      throw new BadRequestException(eligibility.lockReason || 'Cannot unsend messages in a closed conversation.');
    }

    const message = await this.prisma.customerMessage.findFirst({
      where: {
        conversationId: conv.id,
        OR: [{ id: messageId }, { clientMessageId: messageId }],
      },
    });
    if (!message) throw new NotFoundException('Message not found');
    if (message.senderId !== sender.id || message.senderType !== sender.role) {
      throw new ForbiddenException('You can only unsend your own messages.');
    }

    const now = new Date();
    // Preserve flagged messages' original text for safety/moderation audits; clear unflagged text.
    const updated = await this.prisma.customerMessage.update({
      where: { id: message.id },
      data: {
        isDeleted: true,
        deletedAt: now,
        deletedBy: sender.id,
        ...(message.isFlagged ? {} : { text: null, attachmentUrl: null, attachmentType: null }),
      },
    });

    await this.recomputeLastMessage(conv.id);
    const formatted = formatClientMessage(updated);
    const eventPayload = {
      conversationId: conv.id,
      bookingId: conv.bookingId,
      messageId: message.id,
      clientMessageId: message.clientMessageId || null,
      deletedAt: now.toISOString(),
      deletedBy: sender.id,
      message: formatted,
    };
    this.chatGateway.broadcastMessageDeleted(conv.id, eventPayload);
    if (conv.companionId) {
      this.relayChatEventToCompanionBackend(conv, 'message_deleted', eventPayload).catch(() => {});
    }
    return { success: true, ...eventPayload };
  }

  private async recomputeLastMessage(conversationId: string) {
    const latest = await this.prisma.customerMessage.findFirst({
      where: { conversationId },
      orderBy: { createdAt: 'desc' },
    });
    if (!latest) return;
    const label = latest.isDeleted
      ? 'This message was unsent'
      : latest.attachmentUrl && (!latest.text || latest.text === '[Attachment]')
      ? latest.attachmentType === 'video'
        ? '🎥 Video'
        : '📷 Photo'
      : latest.text || '[Attachment]';
    await this.prisma.customerConversation
      .update({
        where: { id: conversationId },
        data: { lastMessage: label, lastMessageAt: latest.createdAt },
      })
      .catch(() => {});
  }

  // ── 8. Search Messages within Authorized Conversation ──────────────────────
  async searchMessages(participant: ParticipantIdentity, conversationId: string, query: string) {
    const conv = await this.prisma.customerConversation.findUnique({
      where: { id: conversationId },
    });
    if (!conv) throw new NotFoundException('Conversation not found');

    if (participant.role === 'customer' && conv.customerId !== participant.id) throw new ForbiddenException();
    if (participant.role === 'companion' && conv.companionId !== participant.id) throw new ForbiddenException();

    return this.prisma.customerMessage.findMany({
      where: {
        conversationId,
        text: { contains: query.trim(), mode: 'insensitive' },
      },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
  }

  // ── 9. S2S Companion Backend Internal Methods ──────────────────────────────
  async internalListCompanionConversations(companionId: string, search?: string) {
    const where: any = { companionId };
    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { customerName: { contains: q, mode: 'insensitive' } },
        { activityName: { contains: q, mode: 'insensitive' } },
        { bookingId: { contains: q, mode: 'insensitive' } },
      ];
    }

    const convs = await this.prisma.customerConversation.findMany({
      where,
      orderBy: { lastMessageAt: 'desc' },
    });

    return convs.map((c) => this.formatConversation(c, 'companion'));
  }

  async internalGetBookingConversation(companionId: string, bookingId: string) {
    const booking = await this.prisma.customerBooking.findUnique({
      where: { id: bookingId },
      include: { customer: true },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.companionId !== companionId) {
      throw new ForbiddenException('Companion is not a participant in this booking');
    }

    return this.getOrCreateBookingConversation(booking.customerId, bookingId);
  }

  // ── 10. Admin Support & Moderation Methods ──────────────────────────────────
  async adminListConversations(query: { search?: string; status?: string; page?: number; limit?: number }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const where: any = {};
    if (query.status) where.status = query.status;
    if (query.search && query.search.trim()) {
      const q = query.search.trim();
      where.OR = [
        { customerName: { contains: q, mode: 'insensitive' } },
        { companionName: { contains: q, mode: 'insensitive' } },
        { bookingId: { contains: q, mode: 'insensitive' } },
        { activityName: { contains: q, mode: 'insensitive' } },
        { lastMessage: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [conversations, total] = await Promise.all([
      this.prisma.customerConversation.findMany({
        where,
        orderBy: { lastMessageAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.customerConversation.count({ where }),
    ]);

    return {
      data: conversations.map((c) => this.formatConversation(c, 'staff')),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async adminGetConversation(conversationId: string) {
    let conv = await this.prisma.customerConversation.findUnique({
      where: { id: conversationId },
      include: {
        messages: {
          orderBy: { createdAt: 'asc' },
          take: 200,
        },
      },
    });
    if (!conv) {
      const msg = await this.prisma.customerMessage.findUnique({
        where: { id: conversationId },
        select: { conversationId: true },
      });
      if (msg?.conversationId) {
        conv = await this.prisma.customerConversation.findUnique({
          where: { id: msg.conversationId },
          include: {
            messages: {
              orderBy: { createdAt: 'asc' },
              take: 200,
            },
          },
        });
      }
    }
    if (!conv) throw new NotFoundException('Conversation not found');
    return {
      conversation: this.formatConversation(conv, 'staff'),
      messages: conv.messages,
    };
  }

  async adminListFlaggedMessages(query: { page?: number; limit?: number }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const [messages, total] = await Promise.all([
      this.prisma.customerMessage.findMany({
        where: { isFlagged: true },
        include: { conversation: true },
        orderBy: { flaggedAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.customerMessage.count({ where: { isFlagged: true } }),
    ]);

    return {
      data: messages,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async adminDecideFlaggedMessage(messageId: string, decision: { action: string; note?: string }, staffId: string) {
    const message = await this.prisma.customerMessage.findUnique({
      where: { id: messageId },
    });
    if (!message) throw new NotFoundException('Message not found');

    const actionUpper = String(decision.action || '').toUpperCase();
    const shouldDismiss = actionUpper === 'DISMISS' || actionUpper === 'TAKE_NO_ACTION';
    const updated = await this.prisma.customerMessage.update({
      where: { id: messageId },
      data: {
        isFlagged: shouldDismiss ? false : true,
        flagReason: `Decision by ${staffId}: ${decision.action} — ${decision.note || ''}`,
      },
    });

    this.logger.log(`Moderator ${staffId} applied ${decision.action} on message ${messageId}`);
    return { success: true, message: updated };
  }

  // ── Helper: Relay chat lifecycle event to Companion Backend via S2S ────────
  private async relayChatEventToCompanionBackend(conv: any, event: string, payload: any) {
    const companionApiUrl = (process.env.COMPANION_API_URL || 'http://localhost:4001').replace(/\/+$/, '');
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;
    if (!internalSecret) {
      throw new Error('Companion chat event relay secret is not configured');
    }

    const maxAttempts = 3;
    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await fetch(`${companionApiUrl}/api/v1/internal/chat/event`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Service-Key': internalSecret,
          },
          body: JSON.stringify({
            companionId: conv.companionId,
            bookingId: conv.bookingId,
            conversationId: conv.id,
            event,
            payload,
          }),
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) {
          const nonRetryable = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
          lastError = new Error(`Companion chat event relay returned HTTP ${res.status}`);
          if (nonRetryable) throw lastError;
          throw lastError;
        }
        return;
      } catch (err: any) {
        lastError = err instanceof Error ? err : new Error(String(err));
        const isNonRetryable = /HTTP 4(?!08|29)\d\d/.test(lastError.message);
        if (attempt < maxAttempts && !isNonRetryable) {
          await new Promise((r) => setTimeout(r, 150 * attempt));
        } else {
          break;
        }
      }
    }
    throw lastError || new Error('Companion chat event relay failed');
  }

  // ── Helper: Relay message to Companion Backend via S2S ─────────────────────
  private async relayToCompanionBackend(
    conv: any,
    message: any,
  ): Promise<{ delivered: boolean; attempts: number; skippedDuplicate: boolean }> {
    const messageId = String(message?.id || '').trim();
    const existingAck = messageId ? this.relayAckByMessageId.get(messageId) : undefined;
    if (existingAck?.status === 'relayed') {
      return { delivered: true, attempts: existingAck.attempts, skippedDuplicate: true };
    }

    const companionApiUrl = (process.env.COMPANION_API_URL || 'http://localhost:4001').replace(/\/+$/, '');
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;
    if (!internalSecret) {
      if (messageId) {
        this.recordRelayAck(messageId, {
          status: 'failed',
          attempts: 0,
          lastAttemptAt: new Date().toISOString(),
          lastError: 'Companion chat relay secret is not configured',
        });
      }
      throw new Error('Companion chat relay secret is not configured');
    }

    const maxAttempts = 3;
    let attempts = 0;
    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      attempts = attempt;
      try {
        const res = await fetch(`${companionApiUrl}/api/v1/internal/chat/relay`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Service-Key': internalSecret,
            ...(messageId ? { 'X-Idempotency-Key': `chat_relay_${messageId}` } : {}),
          },
          body: JSON.stringify({
            bookingId: conv.bookingId,
            conversationId: conv.id,
            messageId: messageId || undefined,
            message,
          }),
          signal: AbortSignal.timeout(12000),
        });
        if (!res.ok) {
          throw new Error(`Companion chat message relay returned HTTP ${res.status}`);
        }
        const json =
          typeof res.json === 'function' ? await res.json().catch(() => null) : null;
        if (json && json.success === false) {
          throw new Error(
            String(json.reason || 'Companion chat message relay reported delivery failure'),
          );
        }
        if (messageId) {
          this.recordRelayAck(messageId, {
            status: 'relayed',
            attempts,
            lastAttemptAt: new Date().toISOString(),
          });
        }
        return { delivered: true, attempts, skippedDuplicate: false };
      } catch (err: any) {
        lastError = err instanceof Error ? err : new Error(String(err));
        const isNonRetryable = /HTTP 4(?!08|29)\d\d/.test(lastError.message);
        if (attempt < maxAttempts && !isNonRetryable) {
          await new Promise((r) => setTimeout(r, 200 * attempt));
        } else {
          break;
        }
      }
    }
    if (messageId) {
      this.recordRelayAck(messageId, {
        status: 'failed',
        attempts,
        lastAttemptAt: new Date().toISOString(),
        lastError: lastError?.message || 'Companion chat message relay failed',
      });
    }
    throw lastError || new Error('Companion chat message relay failed');
  }

  // ── Helper: Dispatch offline notification ──────────────────────────────────
  private async dispatchOfflineNotification(conv: any, sender: ParticipantIdentity, previewText: string) {
    if (sender.role === 'companion' && conv.customerId) {
      const isOnline = this.chatGateway.isUserOnline(conv.customerId);
      if (!isOnline) {
        const title = `New message from ${conv.companionName || 'Companion'}`;
        const body = previewText.length > 80 ? `${previewText.slice(0, 80)}...` : previewText;
        const routeParams = {
          conversationId: conv.id,
          companionName: conv.companionName,
          companionId: conv.companionId,
          bookingId: conv.bookingId,
        };
        await this.prisma.customerNotification.create({
          data: {
            customerId: conv.customerId,
            title,
            description: body,
            category: 'chat',
            icon: 'chat-processing',
            iconColor: '#D4AF37',
            route: 'CompanionChatScreen',
            stack: 'ChatStack',
            routeParams,
          },
        });
        void this.fcmService?.sendToCustomer(conv.customerId, {
          title,
          body,
          category: 'chat',
          route: 'CompanionChatScreen',
          stack: 'ChatStack',
          routeParams,
        }).catch(() => undefined);
      }
    }
  }

  // ── Helper: Sync Concierge message to Admin Support Tickets ───────────────
  private async syncConciergeMessageToSupport(
    conv: any,
    sender: ParticipantIdentity,
    text: string,
  ) {
    if (sender.role !== 'customer') return;

    let ticket = await this.prisma.customerSupportTicket.findFirst({
      where: {
        customerId: sender.id,
        category: { in: ['CONCIERGE', 'BILLING', 'SAFETY', 'BOOKING'] },
        subject: { in: ['CoBuddy Concierge Support', 'Refund Status Inquiry', 'Safety Issue Report', 'Booking Cancellation Request'] },
        status: { in: ['open', 'in_progress'] },
      },
      orderBy: { createdAt: 'desc' },
    });

    const lower = text.toLowerCase();
    let category = 'CONCIERGE';
    let subject = 'CoBuddy Concierge Support';
    let priority = 'MEDIUM';

    if (lower.includes('refund')) {
      category = 'BILLING';
      subject = 'Refund Status Inquiry';
    } else if (lower.includes('safety') || lower.includes('emergency')) {
      category = 'SAFETY';
      subject = 'Safety Issue Report';
      priority = 'CRITICAL';
    } else if (lower.includes('cancel')) {
      category = 'BOOKING';
      subject = 'Booking Cancellation Request';
    }

    if (!ticket) {
      ticket = await this.prisma.customerSupportTicket.create({
        data: {
          customerId: sender.id,
          subject,
          category,
          status: 'open',
          messages: {
            create: {
              senderType: 'customer',
              senderId: sender.id,
              text,
            },
          },
        },
      });

      const customer = await this.prisma.customer.findUnique({
        where: { id: sender.id },
        select: { name: true, phone: true },
      });
      const userName = customer?.name || customer?.phone || 'Customer';

      if (this.companionClient) {
        await this.companionClient.syncTicketToAdmin({
          ticketId: ticket.id,
          userId: sender.id,
          userName,
          userType: 'CUSTOMER',
          categoryCode: category,
          subject,
          message: text,
          priority,
        });
      }
    } else {
      await this.prisma.customerSupportMessage.create({
        data: {
          ticketId: ticket.id,
          senderType: 'customer',
          senderId: sender.id,
          text,
        },
      });

      await this.prisma.customerSupportTicket.update({
        where: { id: ticket.id },
        data: { updatedAt: new Date(), status: 'open' },
      });

      if (this.companionClient) {
        await this.companionClient.syncTicketMessageToAdmin(ticket.id, {
          senderId: sender.id,
          senderType: 'CUSTOMER',
          message: text,
        });
      }
    }

    // Auto-respond for common intents
    this.handleConciergeAutoReply(conv, text).catch(() => {});
  }

  // ── Helper: Smart concierge auto-reply for quick actions ───────────────────
  private async handleConciergeAutoReply(conv: any, text: string) {
    const lower = text.toLowerCase().trim();
    let replyText = '';

    if (lower === 'refund status' || lower.includes('refund')) {
      replyText = 'We checked your account. You have no pending refund requests. If you would like to request a refund for a recent meetup, please specify the booking ID or details, and our support team will assist you.';
    } else if (lower === 'cancel booking' || lower.includes('cancel booking')) {
      replyText = 'To cancel an upcoming booking, go to Bookings > Select the active meetup > Tap Cancel Booking. Our support team has also received your request and is available if you need help.';
    } else if (lower === 'report safety issue' || lower.includes('safety') || lower.includes('emergency')) {
      replyText = 'Your safety is our top priority. For immediate life-threatening emergencies, please call local emergency services (112) or tap the SOS button. Our safety trust team has been alerted to this thread.';
    } else if (lower === 'general help' || lower.includes('help')) {
      replyText = 'Our dedicated support team has received your message and will assist you shortly. Please share any details or questions you have.';
    }

    if (!replyText) return;

    // Small delay so bot feels responsive
    await new Promise((r) => setTimeout(r, 600));

    const replyMsg = await this.prisma.customerMessage.create({
      data: {
        conversationId: conv.id,
        senderType: 'concierge',
        senderId: 'concierge-bot',
        senderName: 'CoBuddy Concierge',
        text: replyText,
      },
    });

    await this.prisma.customerConversation.update({
      where: { id: conv.id },
      data: {
        lastMessage: replyText,
        lastMessageAt: new Date(),
        customerUnreadCount: { increment: 1 },
        unreadCount: { increment: 1 },
      },
    });

    this.chatGateway.broadcastNewMessage(conv.id, replyMsg);
  }

  // ── 8. Real-Time Call Signaling Relay ──────────────────────────────────────
  async relayCallSignal(
    sender: ParticipantIdentity,
    targetId: string,
    payload: {
      callId: string;
      event: string;
      bookingId?: string;
      data?: any;
    },
  ) {
    if (!payload?.callId || !payload?.event) {
      throw new BadRequestException('callId and event are required');
    }

    let conv = await this.prisma.customerConversation.findUnique({
      where: { id: targetId },
    });
    if (!conv && targetId) {
      conv = await this.prisma.customerConversation.findUnique({
        where: { bookingId: targetId },
      });
    }
    if (!conv) {
      throw new NotFoundException('Conversation not found for call signaling');
    }
    if (conv.customerId !== sender.id) {
      throw new ForbiddenException('Not authorized for this call');
    }
    const isCleanupEvent = ALLOWED_LOCKED_CALL_EVENTS.has(payload.event);
    if (isCleanupEvent) {
      const existing = this.pendingInboundCalls.get(sender.id);
      if (existing && (!payload.callId || existing.signal?.callId === payload.callId)) {
        this.pendingInboundCalls.delete(sender.id);
      }
    } else {
      const eligibility = await this.resolveCommunicationEligibility(conv);
      if (!eligibility.canCall) {
        throw new BadRequestException(
          eligibility.lockReason || 'Voice calls are only available on confirmed, paid active bookings.',
        );
      }
    }

    const signal = {
      callId: payload.callId,
      event: payload.event,
      bookingId: payload.bookingId || conv.bookingId || undefined,
      conversationId: conv.id,
      companionId: conv.companionId || undefined,
      customerId: conv.customerId,
      fromRole: 'customer',
      fromId: sender.id,
      fromName: sender.name || conv.customerName || 'Customer',
      data: payload.data ?? null,
      timestamp: new Date().toISOString(),
    };

    const companionApiUrl = (process.env.COMPANION_API_URL || 'http://localhost:4001').replace(/\/+$/, '');
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;
    if (!internalSecret) {
      this.logger.warn('INTERNAL_SERVICE_SECRET missing; cannot relay call signal to companion backend');
      return { relayed: false, reason: 'S2S secret missing' };
    }

    const res = await fetch(`${companionApiUrl}/api/v1/internal/calls/relay`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': internalSecret,
      },
      body: JSON.stringify({
        companionId: conv.companionId,
        bookingId: conv.bookingId,
        conversationId: conv.id,
        signal,
      }),
      signal: AbortSignal.timeout(12000),
    });

    const ok = res.ok;
    if (!ok) {
      this.logger.warn(`[Call Relay] Companion backend returned ${res.status} for ${payload.event}`);
    }
    return { relayed: ok, callId: payload.callId, event: payload.event };
  }

  getIceServers() {
    return { iceServers: resolveConfiguredIceServers() };
  }

  getPendingInboundCall(customerId: string) {
    const entry = this.pendingInboundCalls.get(customerId);
    if (!entry) return { pendingCall: null };
    if (Date.now() > entry.expiresAt) {
      this.pendingInboundCalls.delete(customerId);
      return { pendingCall: null };
    }
    return { pendingCall: entry.signal };
  }

  async handleInboundCallRelay(body: {
    customerId?: string;
    bookingId?: string;
    conversationId?: string;
    signal: any;
  }) {
    let customerId = body?.customerId;
    if (!customerId && body?.conversationId) {
      const conv = await this.prisma.customerConversation.findUnique({
        where: { id: body.conversationId },
        select: { customerId: true },
      });
      customerId = conv?.customerId;
    }
    if (!customerId && body?.bookingId) {
      const booking = await this.prisma.customerBooking.findFirst({
        where: {
          OR: [
            { id: body.bookingId },
            { bookingRef: body.bookingId },
            { sessions: { some: { id: body.bookingId } } },
          ],
        },
        select: { customerId: true },
      });
      customerId = booking?.customerId;
    }

    if (!customerId || !body?.signal) {
      return { delivered: false, reason: 'Recipient customer not resolved' };
    }

    const ev = body.signal?.event;
    if (!ALLOWED_LOCKED_CALL_EVENTS.has(ev)) {
      const convForGate = body.conversationId
        ? await this.prisma.customerConversation?.findUnique?.({ where: { id: body.conversationId } })
        : body.bookingId
          ? await this.prisma.customerConversation?.findUnique?.({ where: { bookingId: body.bookingId } })
          : null;
      if (convForGate) {
        const eligibility = await this.resolveCommunicationEligibility(convForGate);
        if (!eligibility.canCall) {
          return { delivered: false, reason: eligibility.lockReason || 'Booking is not eligible for calls' };
        }
      } else if (body.bookingId && this.prisma.customerBooking?.findUnique) {
        const b = await this.prisma.customerBooking.findUnique({
          where: { id: body.bookingId },
          select: { status: true, paymentStatus: true },
        });
        const bs = String(b?.status || '').toLowerCase();
        const ps = String(b?.paymentStatus || '').toLowerCase();
        if (!b || TERMINAL_BOOKING_STATUSES.has(bs) || !ACTIVE_PAID_BOOKING_STATUSES.has(bs) || ps !== 'completed') {
          return { delivered: false, reason: 'Booking is not active and paid' };
        }
      }
    }
    const signalWithExpiry =
      ev === 'call_initiate' && !body.signal.expiresAt
        ? { ...body.signal, expiresAt: new Date(Date.now() + 45_000).toISOString() }
        : body.signal;
    if (ev === 'call_initiate') {
      this.pendingInboundCalls.set(customerId, {
        signal: signalWithExpiry,
        expiresAt: Date.now() + 45_000,
      });
    } else if (['call_accept', 'call_decline', 'call_end', 'call_busy', 'call_missed', 'call_cancel', 'call_expired'].includes(ev)) {
      const existing = this.pendingInboundCalls.get(customerId);
      if (existing && (!body.signal?.callId || existing.signal?.callId === body.signal.callId)) {
        this.pendingInboundCalls.delete(customerId);
      }
    }

    this.chatGateway.emitCallSignalToUser(customerId, signalWithExpiry);
    return { delivered: true, customerId, event: ev };
  }
}
