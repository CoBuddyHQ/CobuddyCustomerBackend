import { Body, Controller, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { InternalServiceGuard } from '../../common/guards/internal-service.guard';
import { ProfileChangeDecisionDto } from './dto/profile-change-request.dto';
import { ProfileChangeRequestService } from './profile-change-request.service';

@ApiTags('Internal - Profile Change Requests')
@Controller('internal/profile-change-requests')
@UseGuards(InternalServiceGuard)
export class InternalProfileChangeController {
  constructor(private readonly changeRequests: ProfileChangeRequestService) {}

  @Post(':id/decision')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S endpoint for Admin review decision on a customer profile change request' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  decide(@Param('id') id: string, @Body() dto: ProfileChangeDecisionDto) {
    return this.changeRequests.applyAdminDecision(id, dto);
  }
}
