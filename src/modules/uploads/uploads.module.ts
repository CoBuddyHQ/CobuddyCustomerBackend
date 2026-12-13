import { Module } from '@nestjs/common';
import { UploadsController } from './uploads.controller';
import { PublicUploadsController } from './public-uploads.controller';
import { UploadsService } from './uploads.service';
import { PrismaModule } from '../../prisma/prisma.module';

@Module({
  imports: [PrismaModule],
  controllers: [UploadsController, PublicUploadsController],
  providers: [UploadsService],
  exports: [UploadsService],
})
export class UploadsModule {}
