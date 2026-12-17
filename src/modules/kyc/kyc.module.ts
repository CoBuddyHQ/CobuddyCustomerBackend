import { Module } from '@nestjs/common';
import { KycController } from './kyc.controller';
import { InternalKycController } from './internal-kyc.controller';
import { KycService } from './kyc.service';
import { CashfreeDigiLockerService } from './cashfree-digilocker.service';

@Module({
  controllers: [KycController, InternalKycController],
  providers: [KycService, CashfreeDigiLockerService],
  exports: [KycService, CashfreeDigiLockerService],
})
export class KycModule {}
