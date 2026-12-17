import { IsBoolean, IsIn, IsNotEmpty, IsString, IsOptional, ValidateIf } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class SubmitKycDocumentDto {
  @ApiPropertyOptional({ example: 'AADHAAR' })
  @ValidateIf(o => o.docType !== undefined || !o.documentType)
  @IsString()
  @IsNotEmpty()
  @IsIn(['AADHAAR', 'PAN', 'PASSPORT', 'DL', 'DRIVING_LICENSE', 'VOTER_ID'])
  docType: string;

  @ApiPropertyOptional({ example: 'AADHAAR' })
  @IsString()
  @IsNotEmpty()
  @IsIn(['AADHAAR', 'PAN', 'PASSPORT', 'DL', 'DRIVING_LICENSE', 'VOTER_ID'])
  @IsOptional()
  documentType?: string;

  @ApiPropertyOptional({ example: '1234 5678 9012' })
  @ValidateIf(o => o.docNumber !== undefined || !o.documentNumber)
  @IsString()
  @IsNotEmpty()
  docNumber: string;

  @ApiPropertyOptional({ example: '1234 5678 9012' })
  @IsString()
  @IsNotEmpty()
  @IsOptional()
  documentNumber?: string;

  @ApiPropertyOptional({ example: 'Shlok Verma' })
  @IsString()
  @IsNotEmpty()
  legalName: string;
}

export class StartDigiLockerDto {
  @ApiProperty({ example: true, description: 'Explicit consent for DigiLocker verification.' })
  @IsBoolean()
  consentAccepted: boolean;

  @ApiPropertyOptional({ enum: ['AADHAAR', 'PAN', 'DRIVING_LICENCE', 'DRIVING_LICENSE'], default: 'AADHAAR' })
  @IsOptional()
  @IsIn(['AADHAAR', 'PAN', 'DRIVING_LICENCE', 'DRIVING_LICENSE'])
  documentType?: 'AADHAAR' | 'PAN' | 'DRIVING_LICENCE' | 'DRIVING_LICENSE';
}
