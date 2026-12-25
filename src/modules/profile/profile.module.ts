import { Module } from '@nestjs/common';
import { UploadsModule } from '../uploads/uploads.module';
import { ProfileController } from './profile.controller';
import { InternalProfileChangeController } from './internal-profile-change.controller';
import { ProfileService } from './profile.service';
import { ProfileChangeRequestService } from './profile-change-request.service';

@Module({
  imports: [UploadsModule],
  controllers: [ProfileController, InternalProfileChangeController],
  providers: [ProfileService, ProfileChangeRequestService],
  exports: [ProfileService, ProfileChangeRequestService],
})
export class ProfileModule {}
