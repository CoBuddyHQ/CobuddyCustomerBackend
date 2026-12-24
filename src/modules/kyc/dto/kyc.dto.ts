import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsString,
  IsOptional,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  strictBooleanTransform,
  trimStringTransform,
} from '../../../common/utils/field-validation.util';

export class SubmitKycDocumentDto {
  @ApiPropertyOptional({ example: 'AADHAAR' })
  @ValidateIf(o => o.docType !== undefined || !o.documentType)
  @Transform(trimStringTransform)
  @IsString()
  @IsNotEmpty()
  @IsIn(['AADHAAR', 'PAN', 'PASSPORT', 'DL', 'DRIVING_LICENSE', 'DRIVING_LICENCE', 'VOTER_ID'])
  docType: string;

  @ApiPropertyOptional({ example: 'AADHAAR' })
  @Transform(trimStringTransform)
  @IsString()
  @IsNotEmpty()
  @IsIn(['AADHAAR', 'PAN', 'PASSPORT', 'DL', 'DRIVING_LICENSE', 'DRIVING_LICENCE', 'VOTER_ID'])
  @IsOptional()
  documentType?: string;

  @ApiPropertyOptional({ example: '2345 6789 0123' })
  @ValidateIf(o => o.docNumber !== undefined || !o.documentNumber)
  @Transform(trimStringTransform)
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  docNumber: string;

  @ApiPropertyOptional({ example: '2345 6789 0123' })
  @Transform(trimStringTransform)
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  @IsOptional()
  documentNumber?: string;

  @ApiPropertyOptional({ example: 'Shlok Verma' })
  @Transform(trimStringTransform)
  @IsString()
  @IsNotEmpty()
  @MinLength(2)
  @MaxLength(100)
  legalName: string;
}

export class StartDigiLockerDto {
  @ApiProperty({ example: true, description: 'Explicit consent for DigiLocker verification.' })
  @Transform(strictBooleanTransform)
  @IsBoolean()
  consentAccepted: boolean;

  @ApiPropertyOptional({ enum: ['AADHAAR', 'PAN', 'DL', 'DRIVING_LICENCE', 'DRIVING_LICENSE'], default: 'AADHAAR' })
  @IsOptional()
  @Transform(trimStringTransform)
  @IsIn(['AADHAAR', 'PAN', 'DL', 'DRIVING_LICENCE', 'DRIVING_LICENSE'])
  documentType?: 'AADHAAR' | 'PAN' | 'DL' | 'DRIVING_LICENCE' | 'DRIVING_LICENSE';
}

export class CreateLivenessSessionDto {
  @ApiProperty({ example: true, description: 'Explicit biometric capture consent.' })
  @Transform(strictBooleanTransform)
  @IsBoolean()
  consentAccepted: boolean;
}

export class VerifyLivenessDto {
  @ApiProperty({ description: 'Server-issued liveness session ID.' })
  @Transform(trimStringTransform)
  @IsString()
  @IsNotEmpty()
  sessionId: string;

  @ApiProperty({ description: 'Single-use server-issued nonce bound to this session.' })
  @Transform(trimStringTransform)
  @IsString()
  @IsNotEmpty()
  nonce: string;

  @ApiProperty({ example: true, description: 'Explicit biometric capture consent.' })
  @Transform(strictBooleanTransform)
  @IsBoolean()
  consentAccepted: boolean;
}
