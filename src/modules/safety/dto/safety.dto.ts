import {
  IsArray,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { trimStringTransform } from '../../../common/utils/field-validation.util';

export class TriggerSosDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  sessionId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  lat?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  lng?: number;
}

export class CreateTrustedContactDto {
  @ApiProperty()
  @Transform(trimStringTransform)
  @IsString()
  @IsNotEmpty()
  @MinLength(2)
  @MaxLength(80)
  name: string;

  @ApiProperty()
  @Transform(trimStringTransform)
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  @Matches(/^\+?[0-9\s().-]{10,20}$/, { message: 'Enter a valid phone number.' })
  phone: string;

  @ApiProperty()
  @Transform(trimStringTransform)
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  relationship: string;
}

export class UpdateTrustedContactDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trimStringTransform)
  @IsString()
  @IsNotEmpty()
  @MinLength(2)
  @MaxLength(80)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trimStringTransform)
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  @Matches(/^\+?[0-9\s().-]{10,20}$/, { message: 'Enter a valid phone number.' })
  phone?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trimStringTransform)
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  relationship?: string;
}

export class CreateIncidentReportDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  companionId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  bookingId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  incidentType?: string;

  @ApiProperty()
  @Transform(trimStringTransform)
  @IsString()
  @IsNotEmpty()
  @MinLength(5)
  @MaxLength(4000)
  description: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  evidenceUrls?: string[];
}
