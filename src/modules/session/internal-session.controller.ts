import { Body, Controller, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { InternalServiceGuard } from '../../common/guards/internal-service.guard';
import { SessionExtensionService } from './session-extension.service';

@ApiTags('Internal - Sessions')
@Controller('internal/sessions')
@UseGuards(InternalServiceGuard)
export class InternalSessionController {
  constructor(private readonly sessionExtensionService: SessionExtensionService) {}

  @Post(':bookingId/extensions/:extId/respond')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S endpoint for companion accept/decline of a session extension request' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  respondToExtension(
    @Param('bookingId') bookingId: string,
    @Param('extId') extId: string,
    @Body() body: { action: 'accept' | 'decline'; companionId: string; reason?: string },
  ) {
    return this.sessionExtensionService.handleCompanionResponse(bookingId, extId, body);
  }

  @Post(':bookingId/extensions/reconcile-ended')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Expire open extension requests when Companion ends or cancels a session' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  async reconcileEnded(
    @Param('bookingId') bookingId: string,
    @Body() body?: { reason?: string },
  ) {
    await this.sessionExtensionService.expireOpenExtensionsForBooking(
      bookingId,
      body?.reason || 'session_ended',
    );
    return { success: true };
  }
}
