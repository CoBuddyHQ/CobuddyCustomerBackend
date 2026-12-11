import { IsString, IsOptional, IsInt, Min, Max } from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';

const emptyToUndefined = ({ value }: { value: unknown }) => {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }
  return value;
};

export class UpdateProfileDto {
  @ApiPropertyOptional({ example: 'Shlok' })
  @Transform(emptyToUndefined)
  @IsString()
  @IsOptional()
  name?: string;

  @ApiPropertyOptional({ example: 'Tech enthusiast and coffee lover.' })
  @Transform(emptyToUndefined)
  @IsString()
  @IsOptional()
  bio?: string;

  @ApiPropertyOptional({ example: 24 })
  @Transform(emptyToUndefined)
  @IsInt()
  @Min(18)
  @Max(100)
  @IsOptional()
  age?: number;

  @ApiPropertyOptional({ example: 'Male' })
  @Transform(emptyToUndefined)
  @IsString()
  @IsOptional()
  gender?: string;

  @ApiPropertyOptional({ example: 'Mumbai, MH' })
  @Transform(emptyToUndefined)
  @IsString()
  @IsOptional()
  city?: string;

  @ApiPropertyOptional({ example: '15/08/1998' })
  @Transform(emptyToUndefined)
  @IsString()
  @IsOptional()
  dob?: string;

  @ApiPropertyOptional({ example: 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde' })
  @Transform(emptyToUndefined)
  @IsString()
  @IsOptional()
  photoUrl?: string;

  @ApiPropertyOptional({ example: '+91' })
  @Transform(emptyToUndefined)
  @IsString()
  @IsOptional()
  countryCode?: string;
}

export class CompleteOnboardingDto {
  @ApiPropertyOptional()
  @Transform(emptyToUndefined)
  @IsString()
  @IsOptional()
  name?: string;

  @ApiPropertyOptional()
  @Transform(emptyToUndefined)
  @IsString()
  @IsOptional()
  city?: string;

  @ApiPropertyOptional()
  @Transform(emptyToUndefined)
  @IsString()
  @IsOptional()
  gender?: string;

  @ApiPropertyOptional()
  @Transform(emptyToUndefined)
  @IsInt()
  @IsOptional()
  age?: number;
}

export class SubmitLegalConsentDto {
  @ApiPropertyOptional({ example: true })
  @IsOptional()
  tosAccepted?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  privacyAccepted?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  communityGuidelinesAccepted?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  safetyAgreementAccepted?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  allAccepted?: boolean;
}

export class UpdateLocationDto {
  @ApiPropertyOptional({ example: 19.076 })
  @IsOptional()
  latitude?: number;

  @ApiPropertyOptional({ example: 72.8777 })
  @IsOptional()
  longitude?: number;

  @ApiPropertyOptional({ example: 'Mumbai' })
  @IsString()
  @IsOptional()
  city?: string;

  @ApiPropertyOptional({ example: 'Bandra West, Mumbai' })
  @IsString()
  @IsOptional()
  address?: string;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  permissionGranted?: boolean;

  @ApiPropertyOptional({ example: false })
  @IsOptional()
  skipped?: boolean;
}
