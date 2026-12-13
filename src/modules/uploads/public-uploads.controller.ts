import { Controller, Get, Param, Res } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import type { Response } from 'express';
import { UploadsService } from './uploads.service';

@ApiTags('Uploads')
@Controller('uploads/public')
export class PublicUploadsController {
  constructor(private readonly uploadsService: UploadsService) {}

  @Get(':filename')
  @ApiOperation({ summary: 'Serve public chat/media uploads from disk or persistent DB fallback' })
  async getPublicFile(
    @Param('filename') filename: string,
    @Res() res: Response,
  ) {
    await this.uploadsService.streamPublicFile(filename, res);
  }
}
