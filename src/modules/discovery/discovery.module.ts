import { Module } from '@nestjs/common';
import { DiscoveryController } from './discovery.controller';
import { InternalDiscoveryController } from './internal-discovery.controller';
import { DiscoveryService } from './discovery.service';

@Module({
  controllers: [DiscoveryController, InternalDiscoveryController],
  providers: [DiscoveryService],
  exports: [DiscoveryService],
})
export class DiscoveryModule {}
