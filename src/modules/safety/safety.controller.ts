import { Controller, Get, Post, Patch, Delete, Body, Param, UseGuards } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { SafetyService } from './safety.service';
import {
  TriggerSosDto,
  CreateTrustedContactDto,
  UpdateTrustedContactDto,
  CreateIncidentReportDto,
} from './dto/safety.dto';

@ApiTags('Safety')
@ApiBearerAuth('customer-jwt')
@UseGuards(JwtAuthGuard)
@Controller('safety')
export class SafetyController {
  constructor(private readonly safetyService: SafetyService) {}

  @Post('sos/trigger')
  @ApiOperation({ summary: 'Trigger emergency SOS alert' })
  triggerSOS(
    @CurrentCustomer() customer: any,
    @Body() body: TriggerSosDto,
  ) {
    return this.safetyService.triggerSOS(customer.id, body.sessionId, body.lat, body.lng);
  }

  @Patch('sos/:id/resolve')
  @ApiOperation({ summary: 'Resolve emergency SOS alert' })
  resolveSOS(@CurrentCustomer() customer: any, @Param('id') id: string) {
    return this.safetyService.resolveSOS(customer.id, id);
  }

  @Get('sos/history')
  @ApiOperation({ summary: 'Get SOS history' })
  getSOSHistory(@CurrentCustomer() customer: any) {
    return this.safetyService.getSOSHistory(customer.id);
  }

  @Get('trusted-contacts')
  @ApiOperation({ summary: 'List trusted contacts' })
  getTrustedContacts(@CurrentCustomer() customer: any) {
    return this.safetyService.getTrustedContacts(customer.id);
  }

  @Post('trusted-contacts')
  @ApiOperation({ summary: 'Add trusted contact' })
  addTrustedContact(
    @CurrentCustomer() customer: any,
    @Body() body: CreateTrustedContactDto,
  ) {
    return this.safetyService.addTrustedContact(customer.id, body);
  }

  @Patch('trusted-contacts/:id')
  @ApiOperation({ summary: 'Update trusted contact' })
  updateTrustedContact(
    @CurrentCustomer() customer: any,
    @Param('id') id: string,
    @Body() body: UpdateTrustedContactDto,
  ) {
    return this.safetyService.updateTrustedContact(customer.id, id, body);
  }

  @Delete('trusted-contacts/:id')
  @ApiOperation({ summary: 'Delete trusted contact' })
  deleteTrustedContact(@CurrentCustomer() customer: any, @Param('id') id: string) {
    return this.safetyService.deleteTrustedContact(customer.id, id);
  }

  @Post('incidents')
  @ApiOperation({ summary: 'Submit incident report' })
  createIncidentReport(
    @CurrentCustomer() customer: any,
    @Body() body: CreateIncidentReportDto,
  ) {
    return this.safetyService.createIncidentReport(customer.id, body);
  }

  @Get('incidents')
  @ApiOperation({ summary: 'Get submitted incident reports' })
  getIncidentReports(@CurrentCustomer() customer: any) {
    return this.safetyService.getIncidentReports(customer.id);
  }
}
