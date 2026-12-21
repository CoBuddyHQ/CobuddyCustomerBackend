import { Controller, Get, Post, Patch, Delete, Param, Body, Query, UseGuards } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiQuery } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { ChatService } from './chat.service';

@ApiTags('Chat')
@ApiBearerAuth('customer-jwt')
@UseGuards(JwtAuthGuard)
@Controller('chat')
export class ChatController {
  constructor(private readonly chatService: ChatService) {}

  @Get('conversations')
  @ApiOperation({ summary: 'List customer conversations with optional search' })
  @ApiQuery({ name: 'search', required: false })
  listConversations(
    @CurrentCustomer() customer: any,
    @Query('search') search?: string,
  ) {
    return this.chatService.listConversations(customer.id, search);
  }

  @Post('conversations/booking/:bookingId')
  @ApiOperation({ summary: 'Get or create unique conversation for a booking' })
  getOrCreateBookingConv(
    @CurrentCustomer() customer: any,
    @Param('bookingId') bookingId: string,
  ) {
    return this.chatService.getOrCreateBookingConversation(customer.id, bookingId);
  }

  @Post('conversations/companion')
  @ApiOperation({ summary: 'Get or create conversation with companion' })
  getOrCreateCompanionConv(
    @CurrentCustomer() customer: any,
    @Body() body: { companionId: string; bookingId?: string },
  ) {
    return this.chatService.getOrCreateCompanionConversation(customer.id, body.companionId, body.bookingId);
  }

  @Post('conversations/concierge')
  @ApiOperation({ summary: 'Get or create Concierge support chat' })
  getOrCreateConciergeConv(@CurrentCustomer() customer: any) {
    return this.chatService.getOrCreateConciergeConversation(customer.id);
  }

  @Get('conversations/:id/messages')
  @ApiOperation({ summary: 'Get messages for a conversation' })
  getMessages(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Query('page') page = '1',
    @Query('limit') limit = '50',
  ) {
    return this.chatService.getMessages(
      { role: 'customer', id: customer.id, name: customer.name },
      id,
      parseInt(page) || 1,
      parseInt(limit) || 50,
    );
  }

  @Post('conversations/:id/messages')
  @ApiOperation({ summary: 'Send message in conversation' })
  sendMessage(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Body() body: { text?: string; attachmentUrl?: string; attachmentType?: string; clientMessageId?: string },
  ) {
    return this.chatService.sendMessage(
      { role: 'customer', id: customer.id, name: customer.name },
      id,
      body,
    );
  }

  @Patch('conversations/:id/delivered')
  @ApiOperation({ summary: 'Mark messages in conversation as delivered' })
  markAsDelivered(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Body() body?: { messageIds?: string[] },
  ) {
    return this.chatService.markAsDelivered(
      { role: 'customer', id: customer.id },
      id,
      body?.messageIds,
    );
  }

  @Patch('conversations/:id/read')
  @ApiOperation({ summary: 'Mark conversation as read' })
  markAsRead(@CurrentCustomer() customer: any, @Param('id') id: string) {
    return this.chatService.markAsRead(
      { role: 'customer', id: customer.id },
      id,
    );
  }

  @Patch('conversations/:id/messages/:messageId')
  @ApiOperation({ summary: 'Edit own chat message within 15 minutes' })
  editMessage(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @Body() body: { text: string },
  ) {
    return this.chatService.editMessage(
      { role: 'customer', id: customer.id, name: customer.name },
      id,
      messageId,
      body?.text,
    );
  }

  @Delete('conversations/:id/messages/:messageId')
  @ApiOperation({ summary: 'Unsend / delete own chat message' })
  deleteMessage(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Param('messageId') messageId: string,
  ) {
    return this.chatService.deleteMessage(
      { role: 'customer', id: customer.id, name: customer.name },
      id,
      messageId,
    );
  }

  @Get('conversations/:id/search')
  @ApiOperation({ summary: 'Search within a conversation' })
  searchMessages(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Query('q') query: string,
  ) {
    return this.chatService.searchMessages(
      { role: 'customer', id: customer.id },
      id,
      query || '',
    );
  }

  @Get('calls/ice-servers')
  @ApiOperation({ summary: 'Get WebRTC STUN/TURN ICE server configuration' })
  getIceServers() {
    return this.chatService.getIceServers();
  }

  @Get('calls/pending')
  @ApiOperation({ summary: 'Recover active incoming call if socket missed call_initiate' })
  getPendingIncomingCall(@CurrentCustomer() customer: any) {
    return this.chatService.getPendingInboundCall(customer.id);
  }

  @Post('conversations/:id/call/signal')
  @ApiOperation({ summary: 'Relay real-time voice call signal to companion' })
  relayCallSignal(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Body()
    body: {
      callId: string;
      event:
        | 'call_initiate'
        | 'call_ringing'
        | 'call_accept'
        | 'call_decline'
        | 'call_busy'
        | 'call_end'
        | 'call_missed'
        | 'call_cancel'
        | 'call_expired'
        | 'call_video_toggle'
        | 'call_upgrade_request'
        | 'call_upgrade_accept'
        | 'call_upgrade_decline'
        | 'webrtc_offer'
        | 'webrtc_answer'
        | 'webrtc_ice';
      callType?: 'audio' | 'video';
      bookingId?: string;
      data?: any;
    },
  ) {
    return this.chatService.relayCallSignal(
      { role: 'customer', id: customer.id, name: customer.name },
      id,
      body,
    );
  }
}
