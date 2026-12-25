import { Module } from '@nestjs/common';
import { QaFixturesController } from './qa-fixtures.controller';

@Module({
  controllers: [QaFixturesController],
})
export class QaFixturesModule {}
