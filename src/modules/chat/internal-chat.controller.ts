import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiHeader } from '@nestjs/swagger';
import { InternalServiceGuard } from '../../common/guards/internal-service.guard';
import { Optional, BadRequestException } from '@nestjs/common';
import { ChatService } from './chat.service';
import { ChatGateway } from './chat.gateway';

@ApiTags('Internal - Chat')
@Controller('internal/chat')
@UseGuards(InternalServiceGuard)
export class InternalChatController {
  constructor(
    private readonly chatService: ChatService,
    @Optional() private readonly chatGateway?: ChatGateway,
  ) {}

  // ─── Companion S2S Endpoints ───────────────────────────────────────────────

  @Get('companion/:companionId/conversations')
  @ApiOperation({ summary: 'Internal S2S fetch of companion conversations' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  listCompanionConversations(
    @Param('companionId') companionId: string,
    @Query('search') search?: string,
  ) {
    return this.chatService.internalListCompanionConversations(companionId, search);
  }

  @Post('companion/:companionId/booking/:bookingId')
  @ApiOperation({ summary: 'Internal S2S get/create conversation for a booking' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  getCompanionBookingConversation(
    @Param('companionId') companionId: string,
    @Param('bookingId') bookingId: string,
  ) {
    return this.chatService.internalGetBookingConversation(companionId, bookingId);
  }

  @Get('companion/:companionId/conversations/:conversationId/messages')
  @ApiOperation({ summary: 'Internal S2S fetch of messages for companion' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  getCompanionMessages(
    @Param('companionId') companionId: string,
    @Param('conversationId') conversationId: string,
    @Query('page') page = '1',
    @Query('limit') limit = '50',
  ) {
    return this.chatService.getMessages(
      { role: 'companion', id: companionId },
      conversationId,
      parseInt(page) || 1,
      parseInt(limit) || 50,
    );
  }

  @Post('companion/:companionId/conversations/:conversationId/messages')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Internal S2S send message from companion' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  sendCompanionMessage(
    @Param('companionId') companionId: string,
    @Param('conversationId') conversationId: string,
    @Body() body: { text?: string; attachmentUrl?: string; attachmentType?: string; clientMessageId?: string; companionName?: string },
  ) {
    return this.chatService.sendMessage(
      { role: 'companion', id: companionId, name: body.companionName },
      conversationId,
      body,
    );
  }

  @Patch('companion/:companionId/conversations/:conversationId/delivered')
  @ApiOperation({ summary: 'Internal S2S mark messages delivered by companion' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  markCompanionDelivered(
    @Param('companionId') companionId: string,
    @Param('conversationId') conversationId: string,
    @Body() body?: { messageIds?: string[] },
  ) {
    return this.chatService.markAsDelivered(
      { role: 'companion', id: companionId },
      conversationId,
      body?.messageIds,
    );
  }

  @Patch('companion/:companionId/conversations/:conversationId/read')
  @ApiOperation({ summary: 'Internal S2S mark conversation read by companion' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  markCompanionRead(
    @Param('companionId') companionId: string,
    @Param('conversationId') conversationId: string,
  ) {
    return this.chatService.markAsRead(
      { role: 'companion', id: companionId },
      conversationId,
    );
  }

  @Patch('companion/:companionId/conversations/:conversationId/messages/:messageId')
  @ApiOperation({ summary: 'Internal S2S edit message by companion' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  editCompanionMessage(
    @Param('companionId') companionId: string,
    @Param('conversationId') conversationId: string,
    @Param('messageId') messageId: string,
    @Body() body: { text: string },
  ) {
    return this.chatService.editMessage(
      { role: 'companion', id: companionId },
      conversationId,
      messageId,
      body?.text,
    );
  }

  @Delete('companion/:companionId/conversations/:conversationId/messages/:messageId')
  @ApiOperation({ summary: 'Internal S2S unsend/delete message by companion' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  deleteCompanionMessage(
    @Param('companionId') companionId: string,
    @Param('conversationId') conversationId: string,
    @Param('messageId') messageId: string,
  ) {
    return this.chatService.deleteMessage(
      { role: 'companion', id: companionId },
      conversationId,
      messageId,
    );
  }

  // ─── Admin S2S Endpoints ───────────────────────────────────────────────────

  @Post('calls/relay')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S voice call signal relay from Companion Backend' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  relayInboundCallSignal(
    @Body()
    body: {
      customerId?: string;
      bookingId?: string;
      conversationId?: string;
      signal: any;
    },
  ) {
    return this.chatService.handleInboundCallRelay(body);
  }

  @Get('admin/conversations')
  @ApiOperation({ summary: 'Internal S2S search conversations for Admin Support' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  adminListConversations(
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('page') page = '1',
    @Query('limit') limit = '20',
  ) {
    return this.chatService.adminListConversations({
      search,
      status,
      page: parseInt(page) || 1,
      limit: parseInt(limit) || 20,
    });
  }

  @Get('admin/conversations/:id')
  @ApiOperation({ summary: 'Internal S2S get conversation transcript for Admin' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  adminGetConversation(@Param('id') conversationId: string) {
    return this.chatService.adminGetConversation(conversationId);
  }

  @Get('admin/conversations/:id/transcript')
  @ApiOperation({ summary: 'Internal S2S get conversation transcript for Admin (alias)' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  adminGetConversationTranscript(@Param('id') conversationId: string) {
    return this.chatService.adminGetConversation(conversationId);
  }

  @Post('admin/conversations/:id/messages')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Internal S2S reply from Admin Staff' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  adminSendMessage(
    @Param('id') conversationId: string,
    @Body() body: { staffId: string; staffName?: string; text: string; clientMessageId?: string },
  ) {
    return this.chatService.sendMessage(
      { role: 'staff', id: body.staffId, name: body.staffName || 'CoBuddy Support' },
      conversationId,
      { text: body.text, clientMessageId: body.clientMessageId },
    );
  }

  @Get('admin/flagged')
  @ApiOperation({ summary: 'Internal S2S list flagged messages for Admin Moderation' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  adminListFlagged(
    @Query('page') page = '1',
    @Query('limit') limit = '20',
  ) {
    return this.chatService.adminListFlaggedMessages({
      page: parseInt(page) || 1,
      limit: parseInt(limit) || 20,
    });
  }

  @Post(['admin/messages/:id/decide', 'admin/messages/:id/flag-decision'])
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S decide flagged message' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  adminDecideFlagged(
    @Param('id') messageId: string,
    @Body() body: { action: string; note?: string; staffId: string },
  ) {
    return this.chatService.adminDecideFlaggedMessage(messageId, body, body.staffId);
  }

  @Post('location-relay')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S relay of authorized booking live location to booking-scoped room (never logs coords)' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  relayBookingLocation(
    @Body()
    body: {
      bookingId: string;
      stopped?: boolean;
      reason?: string;
      userType?: 'COMPANION' | 'CUSTOMER';
      latitude?: number;
      longitude?: number;
      accuracy?: number | null;
      heading?: number | null;
      timestamp?: string;
    },
  ) {
    const bookingId = String(body?.bookingId || '').trim();
    if (!bookingId || bookingId.length > 100) {
      throw new BadRequestException('bookingId is required');
    }
    if (body.stopped) {
      this.chatGateway?.emitBookingLocationStopped(bookingId, body.reason || 'stopped');
      return { relayed: true, active: false };
    }
    if (
      typeof body.latitude !== 'number' ||
      !Number.isFinite(body.latitude) ||
      Math.abs(body.latitude) > 90 ||
      typeof body.longitude !== 'number' ||
      !Number.isFinite(body.longitude) ||
      Math.abs(body.longitude) > 180
    ) {
      throw new BadRequestException('Valid latitude and longitude are required');
    }
    const timestamp = body.timestamp ? new Date(body.timestamp).toISOString() : new Date().toISOString();
    this.chatGateway?.emitBookingLocationUpdate(bookingId, {
      bookingId,
      userType: body.userType === 'CUSTOMER' ? 'CUSTOMER' : 'COMPANION',
      latitude: body.latitude,
      longitude: body.longitude,
      accuracy: typeof body.accuracy === 'number' && Number.isFinite(body.accuracy) ? body.accuracy : null,
      heading: typeof body.heading === 'number' && Number.isFinite(body.heading) ? body.heading : null,
      timestamp,
      isStale: false,
    });
    return { relayed: true, active: true };
  }
}

