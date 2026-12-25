import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  WsException,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger, Inject, Optional, forwardRef, OnModuleDestroy } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ChatService } from './chat.service';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService, SessionRevocationEvent } from '../../common/redis/redis.service';
import { parseCorsOrigin } from '../../config/redis';

@WebSocketGateway({
  cors: {
    origin: parseCorsOrigin(process.env.CORS_ORIGIN, process.env.NODE_ENV === 'production'),
    credentials: true,
  },
  namespace: 'chat',
})
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit, OnModuleDestroy {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(ChatGateway.name);
  // Real presence map: userId -> active socket count
  private readonly presenceMap = new Map<string, number>();
  private unsubscribeRevocation: (() => void) | null = null;

  constructor(
    @Inject(forwardRef(() => ChatService))
    private readonly chatService: ChatService,
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  afterInit() {
    if (this.redisService && !this.unsubscribeRevocation) {
      this.unsubscribeRevocation = this.redisService.onSessionRevoked((event) => {
        this.forceDisconnectRevokedSession(event);
      });
    }
  }

  onModuleDestroy() {
    this.unsubscribeRevocation?.();
    this.unsubscribeRevocation = null;
  }

  public forceDisconnectRevokedSession(event: SessionRevocationEvent) {
    if (!this.server) return;
    const room = event.sid && !event.all ? `sid_${event.sid}` : `user_${event.userId}`;
    this.server.to(room).emit('session_revoked', {
      reason: event.reason || 'session_revoked',
      sid: event.sid || null,
      all: Boolean(event.all),
    });
    if (typeof (this.server.in(room) as any)?.disconnectSockets === 'function') {
      (this.server.in(room) as any).disconnectSockets(true);
    }
  }

  public isUserOnline(userId?: string | null): boolean {
    if (!userId) return false;
    return (this.presenceMap.get(userId) || 0) > 0;
  }

  // ── Authenticate Socket on Connection ──────────────────────────────────────
  async handleConnection(client: Socket) {
    try {
      const authHeader = client.handshake.headers.authorization;
      const token =
        client.handshake.auth?.token ||
        (authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null);

      if (!token) {
        this.logger.warn(`Socket ${client.id} disconnected: Missing auth token`);
        client.disconnect();
        return;
      }

      const isProduction = process.env.NODE_ENV === 'production';
      const customerSecret = process.env.JWT_SECRET || process.env.JWT_ACCESS_SECRET;
      const companionSecret =
        process.env.COMPANION_JWT_SECRET ||
        (!isProduction ? 'cobuddy-companion-jwt-secret-dev-change-in-production' : undefined);
      const adminSecret = process.env.ADMIN_JWT_SECRET;

      let payload: any = null;
      let verifiedRole: 'customer' | 'companion' | 'staff' | null = null;

      // 1. Try Customer verification
      if (customerSecret) {
        try {
          const res = await this.jwtService.verifyAsync(token, { secret: customerSecret });
          if (res?.sub) {
            payload = res;
            verifiedRole = 'customer';
          }
        } catch {
          // Try next role
        }
      }

      // 2. Try Companion verification if not customer
      if (!payload && companionSecret) {
        try {
          const res = await this.jwtService.verifyAsync(token, { secret: companionSecret });
          if (res?.sub) {
            payload = res;
            verifiedRole = 'companion';
          }
        } catch {
          // Try next role
        }
      }

      // 3. Try Admin verification ONLY if Admin secret matches AND role is staff
      if (!payload && adminSecret) {
        try {
          const res = await this.jwtService.verifyAsync(token, { secret: adminSecret });
          const staffRoles = ['SUPER_ADMIN', 'SUPPORT_AGENT', 'SUPPORT_LEAD', 'MODERATOR', 'SAFETY_OPERATOR', 'LEGAL_ADMIN'];
          const hasStaffRole = Array.isArray(res?.roles) && res.roles.some((r: string) => staffRoles.includes(r));
          if (res?.sub && hasStaffRole) {
            payload = res;
            verifiedRole = 'staff';
          }
        } catch {
          // Failed admin verification
        }
      }

      if (!payload || !payload.sub || !verifiedRole) {
        this.logger.warn(`Socket ${client.id} disconnected: JWT signature verification failed or role unauthorized`);
        client.disconnect();
        return;
      }

      const userId = String(payload.sub);
      const role = verifiedRole;
      const sid = payload.sid ? String(payload.sid) : null;

      if (role === 'customer') {
        if (sid && this.redisService && (await this.redisService.isSidRevoked(sid))) {
          client.emit('session_revoked', { reason: 'session_revoked', sid, all: false });
          client.disconnect();
          return;
        }
        if (this.prisma?.customer?.findUnique) {
          const customer = await this.prisma.customer
            .findUnique({
              where: { id: userId },
              select: { accountStatus: true, tokenVersion: true },
            })
            .catch(() => null);
          if (!customer || ['deleted', 'deactivated', 'suspended'].includes(customer.accountStatus)) {
            client.emit('session_revoked', { reason: 'account_inactive', sid, all: true });
            client.disconnect();
            return;
          }
          if (Number(payload.tv ?? 0) < Number((customer as any).tokenVersion ?? 0)) {
            client.emit('session_revoked', { reason: 'logout_all', sid, all: true });
            client.disconnect();
            return;
          }
        }
        if (sid && this.prisma?.customerRefreshToken?.findUnique) {
          const sess = await this.prisma.customerRefreshToken
            .findUnique({ where: { sid }, select: { revokedAt: true, expiresAt: true } })
            .catch(() => null);
          if (!sess || sess.revokedAt || sess.expiresAt < new Date()) {
            client.emit('session_revoked', { reason: 'session_revoked', sid, all: false });
            client.disconnect();
            return;
          }
        }
      }

      client.data.user = {
        id: userId,
        role,
        sid,
        name: payload.name || payload.displayName || (role === 'companion' ? 'Companion' : role === 'staff' ? 'Staff Operator' : 'Customer'),
      };
      if (typeof client.join === 'function') {
        await client.join(`user_${userId}`);
        if (sid) {
          await client.join(`sid_${sid}`);
        }
      }

      // Update real presence without blocking handshake on Redis or broadcasting globally
      const count = (this.presenceMap.get(userId) || 0) + 1;
      this.presenceMap.set(userId, count);
      void this.redisService?.setWithTtl(`presence:${userId}`, String(count), 3600).catch(() => {});

      this.logger.log(`Socket ${client.id} authenticated as ${role}: ${userId} (active: ${count})`);
    } catch (err: any) {
      this.logger.warn(`Socket ${client.id} handshake failed: ${err.message}`);
      client.disconnect();
    }
  }

  handleDisconnect(client: Socket) {
    const user = client.data?.user;
    if (user?.id) {
      const count = (this.presenceMap.get(user.id) || 1) - 1;
      if (count <= 0) {
        this.presenceMap.delete(user.id);
        void this.redisService?.del(`presence:${user.id}`).catch(() => {});
        this.logger.log(`User ${user.id} went offline`);
      } else {
        this.presenceMap.set(user.id, count);
        void this.redisService?.setWithTtl(`presence:${user.id}`, String(count), 3600).catch(() => {});
      }
    }
    this.logger.log(`Socket ${client.id} disconnected`);
  }

  // ── Leave Conversation Room ───────────────────────────────────────────────
  @SubscribeMessage('leave_conversation')
  handleLeaveConversation(
    @MessageBody() data: { conversationId?: string },
    @ConnectedSocket() client: Socket,
  ) {
    if (data?.conversationId) {
      const room = `conversation_${data.conversationId}`;
      void client.leave(room);
      return { event: 'left', conversationId: data.conversationId, room };
    }
    return { event: 'left' };
  }

  // ── Join Conversation Room ────────────────────────────────────────────────
  @SubscribeMessage('join_conversation')
  async handleJoinConversation(
    @MessageBody() data: { conversationId: string },
    @ConnectedSocket() client: Socket,
  ) {
    const user = client.data?.user;
    if (!user) {
      throw new WsException('Unauthorized');
    }

    if (!data?.conversationId) {
      throw new WsException('conversationId is required');
    }

    const conversation = await this.prisma.customerConversation.findUnique({
      where: { id: data.conversationId },
    });

    if (!conversation) {
      throw new WsException('Conversation not found');
    }

    if (user.role === 'customer' && conversation.customerId !== user.id) {
      throw new WsException('Forbidden: You are not a participant in this conversation');
    }
    if (user.role === 'companion' && conversation.companionId !== user.id) {
      throw new WsException('Forbidden: You are not a participant in this conversation');
    }

    const room = `conversation_${data.conversationId}`;
    client.join(room);
    this.logger.log(`${user.role} ${user.id} joined room: ${room}`);

    return { event: 'joined', conversationId: data.conversationId, room };
  }

  // ── Send Message via Socket ────────────────────────────────────────────────
  @SubscribeMessage('send_message')
  async handleSendMessage(
    @MessageBody()
    data: {
      conversationId: string;
      text?: string;
      attachmentUrl?: string;
      attachmentType?: string;
      clientMessageId?: string;
    },
    @ConnectedSocket() client: Socket,
  ) {
    const user = client.data?.user;
    if (!user) throw new WsException('Unauthorized');

    try {
      const message = await this.chatService.sendMessage(user, data.conversationId, {
        text: data.text,
        attachmentUrl: data.attachmentUrl,
        attachmentType: data.attachmentType,
        clientMessageId: data.clientMessageId,
      });
      return { success: true, message };
    } catch (err: any) {
      throw new WsException(err.message || 'Failed to send message');
    }
  }

  @SubscribeMessage('mark_delivered')
  async handleMarkDelivered(
    @MessageBody() data: { conversationId: string; messageIds?: string[] },
    @ConnectedSocket() client: Socket,
  ) {
    const user = client.data?.user;
    if (!user || !data?.conversationId) return;
    try {
      return await this.chatService.markAsDelivered(user, data.conversationId, data.messageIds);
    } catch {
      return;
    }
  }

  @SubscribeMessage('mark_read')
  async handleMarkRead(
    @MessageBody() data: { conversationId: string },
    @ConnectedSocket() client: Socket,
  ) {
    const user = client.data?.user;
    if (!user || !data?.conversationId) return;
    try {
      return await this.chatService.markAsRead(user, data.conversationId);
    } catch {
      return;
    }
  }

  // ── Typing Indicator (participant + active conversation only) ──────────────
  @SubscribeMessage('typing')
  async handleTyping(
    @MessageBody() data: { conversationId: string; isTyping: boolean },
    @ConnectedSocket() client: Socket,
  ) {
    const user = client.data?.user;
    if (!user || !data?.conversationId) return;

    const conversation = await this.prisma.customerConversation
      .findUnique({
        where: { id: data.conversationId },
        select: { id: true, customerId: true, companionId: true, status: true },
      })
      .catch(() => null);
    if (!conversation || conversation.status !== 'active') return;
    const isParticipant =
      (user.role === 'customer' && conversation.customerId === user.id) ||
      (user.role === 'companion' && conversation.companionId === user.id) ||
      user.role === 'staff';
    if (!isParticipant) return;

    const room = `conversation_${data.conversationId}`;
    client.to(room).emit('user_typing', {
      conversationId: data.conversationId,
      userId: user.id,
      role: user.role,
      isTyping: !!data.isTyping,
    });
  }

  // ── Broadcast Helpers ──────────────────────────────────────────────────────
  public broadcastNewMessage(conversationId: string, message: any, recipientUserId?: string | null) {
    const room = `conversation_${conversationId}`;
    if (this.server) {
      this.server.to(room).emit('new_message', message);
      this.server.to(room).emit('receive_message', message);
      if (recipientUserId) {
        this.server.to(`user_${recipientUserId}`).emit('new_message', message);
      }
    }
  }

  public broadcastDeliveryReceipt(conversationId: string, payload: any, recipientUserId?: string | null) {
    if (!this.server) return;
    const room = `conversation_${conversationId}`;
    this.server.to(room).emit('message_delivered', payload);
    if (recipientUserId) {
      this.server.to(`user_${recipientUserId}`).emit('message_delivered', payload);
    }
  }

  public broadcastReadReceipt(conversationId: string, userId: string, role: string, readAt?: string) {
    if (!this.server) return;
    const room = `conversation_${conversationId}`;
    this.server.to(room).emit('messages_read', {
      conversationId,
      userId,
      role,
      readAt: readAt || new Date().toISOString(),
    });
  }

  public broadcastMessageEdited(conversationId: string, message: any) {
    if (!this.server) return;
    this.server.to(`conversation_${conversationId}`).emit('message_edited', {
      conversationId,
      message,
    });
  }

  public broadcastMessageDeleted(conversationId: string, payload: any) {
    if (!this.server) return;
    this.server.to(`conversation_${conversationId}`).emit('message_deleted', payload);
  }

  public broadcastConversationLocked(conversationId: string, payload: any) {
    if (!this.server) return;
    this.server.to(`conversation_${conversationId}`).emit('conversation_locked', payload);
  }

  public emitCallSignalToUser(userId: string, signal: any) {
    if (!this.server || !userId) return;
    const room = `user_${userId}`;
    this.server.to(room).emit('call_signal', signal);
    if (signal?.event === 'call_initiate') {
      this.server.to(room).emit('incoming_call', signal);
    }
  }

  // ── Booking-Scoped Live Location Rooms (Strict Membership + Active Status) ─
  @SubscribeMessage('join_booking_location')
  async handleJoinBookingLocation(
    @MessageBody() data: { bookingId?: string },
    @ConnectedSocket() client: Socket,
  ) {
    const user = client.data?.user;
    if (!user) throw new WsException('Unauthorized');
    const bookingId = String(data?.bookingId || '').trim();
    if (!bookingId || bookingId.length > 100) {
      throw new WsException('bookingId is required');
    }
    const booking = await this.prisma.customerBooking.findUnique({
      where: { id: bookingId },
      select: { id: true, customerId: true, companionId: true, status: true },
    });
    if (!booking) throw new WsException('Booking not found');
    const isAllowedRole =
      (user.role === 'customer' && booking.customerId === user.id) ||
      (user.role === 'companion' && booking.companionId === user.id) ||
      user.role === 'staff';
    if (!isAllowedRole) {
      throw new WsException('Forbidden: You are not authorized for this booking location');
    }
    const activeStatuses = ['confirmed', 'upcoming', 'arriving', 'checked_in', 'active', 'in_progress', 'extending', 'extended'];
    if (!activeStatuses.includes(String(booking.status || '').toLowerCase())) {
      throw new WsException('Live location sharing is closed for this booking');
    }
    const room = `booking_loc_${bookingId}`;
    void client.join(room);
    return { event: 'joined_booking_location', bookingId, room };
  }

  @SubscribeMessage('leave_booking_location')
  handleLeaveBookingLocation(
    @MessageBody() data: { bookingId?: string },
    @ConnectedSocket() client: Socket,
  ) {
    const bookingId = String(data?.bookingId || '').trim();
    if (bookingId) {
      void client.leave(`booking_loc_${bookingId}`);
    }
    return { event: 'left_booking_location', bookingId };
  }

  public emitBookingLocationUpdate(
    bookingId: string,
    payload: {
      bookingId: string;
      userType: 'COMPANION' | 'CUSTOMER';
      latitude: number;
      longitude: number;
      accuracy?: number | null;
      heading?: number | null;
      timestamp: string;
      isStale?: boolean;
    },
  ) {
    if (!this.server || !bookingId) return;
    this.server.to(`booking_loc_${bookingId}`).emit('booking_location_updated', payload);
  }

  public emitBookingLocationStopped(bookingId: string, reason = 'stopped') {
    if (!this.server || !bookingId) return;
    this.server.to(`booking_loc_${bookingId}`).emit('booking_location_stopped', {
      bookingId,
      active: false,
      reason,
      stoppedAt: new Date().toISOString(),
    });
  }

  public emitSessionExtensionUpdated(
    bookingId: string,
    customerId: string | null | undefined,
    payload: Record<string, any>,
  ) {
    if (!this.server) return;
    const enriched = {
      ...payload,
      bookingId,
      serverTime: payload.serverTime || new Date().toISOString(),
    };
    if (customerId) {
      this.server.to(`user_${customerId}`).emit('session:extension_updated', enriched);
    }
    if (bookingId) {
      this.server.to(`booking_loc_${bookingId}`).emit('session:extension_updated', enriched);
    }
  }

  public emitSessionUpdated(
    bookingId: string,
    customerId: string | null | undefined,
    payload: Record<string, any>,
  ) {
    if (!this.server) return;
    const enriched = {
      ...payload,
      bookingId,
      serverTime: payload.serverTime || new Date().toISOString(),
    };
    if (customerId) {
      this.server.to(`user_${customerId}`).emit('session:updated', enriched);
    }
    if (bookingId) {
      this.server.to(`booking_loc_${bookingId}`).emit('session:updated', enriched);
    }
  }
}
