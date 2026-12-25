import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { InternalServiceGuard } from '../../common/guards/internal-service.guard';
import { CompanionClientService } from '../companion-client/companion-client.service';

@ApiTags('Internal - Discovery')
@Controller('internal/companions')
@UseGuards(InternalServiceGuard)
export class InternalDiscoveryController {
  constructor(private readonly companionClient: CompanionClientService) {}

  @Post('presence')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Invalidate Customer discovery cache when a Companion presence changes' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  handlePresenceUpdate(
    @Body()
    body: {
      companionId?: string;
      id?: string;
      isOnline?: boolean;
      unavailableReason?: string | null;
    },
  ) {
    const companionId = (body?.companionId || body?.id || '').trim();
    this.companionClient.clearCompanionsCache();
    if (companionId) {
      this.companionClient.invalidateCompanionDetailCache(companionId);
    }
    return {
      success: true,
      invalidated: true,
      companionId: companionId || null,
      isOnline: typeof body?.isOnline === 'boolean' ? body.isOnline : null,
    };
  }
}
