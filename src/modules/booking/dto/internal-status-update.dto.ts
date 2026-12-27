import { IsString, IsDateString, IsNotEmpty, IsOptional, IsNumber } from 'class-validator';

export class InternalStatusUpdateDto {
  @IsString()
  @IsNotEmpty()
  status: string;

  @IsOptional()
  @IsDateString()
  acceptedAt?: string;

  @IsOptional()
  @IsDateString()
  paymentDueAt?: string;

  @IsOptional()
  @IsString()
  customerBookingId?: string;

  @IsOptional()
  @IsString()
  bookingId?: string;

  @IsOptional()
  @IsString()
  passCode?: string;

  @IsOptional()
  @IsString()
  sessionPassCode?: string;

  @IsOptional()
  @IsString()
  reason?: string;

  @IsOptional()
  @IsString()
  companionId?: string;

  @IsOptional()
  @IsString()
  sessionId?: string;

  @IsOptional()
  @IsNumber()
  companionEarnings?: number;

  @IsOptional()
  @IsString()
  newStart?: string;

  @IsOptional()
  @IsString()
  newEnd?: string;

  @IsOptional()
  @IsString()
  startedAt?: string;

  @IsOptional()
  @IsString()
  endedAt?: string;

  @IsOptional()
  @IsString()
  eventTimestamp?: string;

  @IsOptional()
  @IsString()
  companionSessionId?: string;

  @IsOptional()
  @IsString()
  actorType?: string;

  @IsOptional()
  @IsString()
  actorId?: string;

  @IsOptional()
  @IsString()
  endedByActorType?: string;

  @IsOptional()
  @IsString()
  endedByActorId?: string;

  @IsOptional()
  @IsString()
  sourceEvent?: string;

  @IsOptional()
  @IsString()
  endCategory?: string;

  @IsOptional()
  @IsNumber()
  extraMinutes?: number;
}
