import { Module, forwardRef } from '@nestjs/common';
import { SessionController } from './session.controller';
import { InternalSessionController } from './internal-session.controller';
import { SessionService } from './session.service';
import { SessionExtensionService } from './session-extension.service';
import { BookingModule } from '../booking/booking.module';
import { ChatModule } from '../chat/chat.module';
import { PaymentModule } from '../payment/payment.module';

@Module({
  imports: [BookingModule, ChatModule, forwardRef(() => PaymentModule)],
  controllers: [SessionController, InternalSessionController],
  providers: [SessionService, SessionExtensionService],
  exports: [SessionService, SessionExtensionService],
})
export class SessionModule {}
