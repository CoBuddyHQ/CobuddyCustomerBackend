import { Module } from '@nestjs/common';
import { KycController } from './kyc.controller';
import { InternalKycController } from './internal-kyc.controller';
import { KycService } from './kyc.service';
import { CashfreeDigiLockerService } from './cashfree-digilocker.service';
import { LivenessSessionService } from './liveness-session.service';

@Module({
  controllers: [KycController, InternalKycController],
  providers: [KycService, CashfreeDigiLockerService, LivenessSessionService],
  exports: [KycService, CashfreeDigiLockerService, LivenessSessionService],
})
export class KycModule {}
