import {
  IsString,
  IsOptional,
  IsInt,
  IsBoolean,
  IsArray,
  IsNumber,
  ValidateNested,
  Min,
  Max,
  MinLength,
  MaxLength,
  Matches,
  ArrayMinSize,
  ArrayMaxSize,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  strictBooleanTransform,
  trimStringTransform,
} from '../../../common/utils/field-validation.util';

const emptyToUndefined = ({ value }: { value: unknown }) => {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }
  return value;
};

const emptyToNull = ({ value }: { value: unknown }) => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  return value;
};

export class UpdateProfileDto {
  @ApiPropertyOptional({ example: 'Shlok' })
  @Transform(emptyToUndefined)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  @IsOptional()
  name?: string;

  @ApiPropertyOptional({ example: 'Tech enthusiast and coffee lover.' })
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(300)
  @IsOptional()
  bio?: string | null;

  @ApiPropertyOptional({ example: 24 })
  @Transform(emptyToUndefined)
  @Type(() => Number)
  @IsInt()
  @Min(18)
  @Max(120)
  @IsOptional()
  age?: number;

  @ApiPropertyOptional({ example: 'Male' })
  @Transform(emptyToUndefined)
  @IsString()
  @MaxLength(40)
  @IsOptional()
  gender?: string;

  @ApiPropertyOptional({ example: 'Mumbai, MH' })
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(100)
  @IsOptional()
  city?: string | null;

  @ApiPropertyOptional({ example: '15/08/1998' })
  @Transform(emptyToUndefined)
  @IsString()
  @Matches(/^\d{2}\/\d{2}\/\d{4}$/, { message: 'Date of birth must use DD/MM/YYYY format.' })
  @IsOptional()
  dob?: string;

  @ApiPropertyOptional({ example: 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde' })
  @Transform(emptyToUndefined)
  @IsString()
  @MaxLength(1024)
  @Matches(/^(https?:\/\/|\/uploads\/)/i, { message: 'Invalid photo URL format.' })
  @IsOptional()
  photoUrl?: string;

  @ApiPropertyOptional({ example: '+91' })
  @Transform(emptyToUndefined)
  @IsString()
  @Matches(/^\+\d{1,4}$/, { message: 'Invalid country code format.' })
  @IsOptional()
  countryCode?: string;
}

export class CompleteOnboardingDto {
  @ApiPropertyOptional()
  @Transform(emptyToUndefined)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  @IsOptional()
  name?: string;

  @ApiPropertyOptional()
  @Transform(emptyToUndefined)
  @IsString()
  @MaxLength(100)
  @IsOptional()
  city?: string;

  @ApiPropertyOptional()
  @Transform(emptyToUndefined)
  @IsString()
  @MaxLength(40)
  @IsOptional()
  gender?: string;

  @ApiPropertyOptional()
  @Transform(emptyToUndefined)
  @Type(() => Number)
  @IsInt()
  @Min(18)
  @Max(120)
  @IsOptional()
  age?: number;
}

export class AcceptedPolicyItemDto {
  @ApiPropertyOptional({ example: '906b61ab-dcad-43c1-8b1e-46a24ad22932' })
  @IsOptional()
  @IsString()
  policyId?: string;

  @ApiPropertyOptional({ example: 'TERMS' })
  @IsOptional()
  @IsString()
  docKey?: string;

  @ApiPropertyOptional({ example: '1.0' })
  @IsOptional()
  @IsString()
  version?: string;
}

export class SubmitLegalConsentDto {
  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @Transform(strictBooleanTransform)
  @IsBoolean()
  tosAccepted?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @Transform(strictBooleanTransform)
  @IsBoolean()
  privacyAccepted?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @Transform(strictBooleanTransform)
  @IsBoolean()
  communityGuidelinesAccepted?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @Transform(strictBooleanTransform)
  @IsBoolean()
  safetyAgreementAccepted?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @Transform(strictBooleanTransform)
  @IsBoolean()
  allAccepted?: boolean;

  @ApiPropertyOptional({ type: [AcceptedPolicyItemDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AcceptedPolicyItemDto)
  acceptedPolicies?: AcceptedPolicyItemDto[];

  @ApiPropertyOptional({ type: [AcceptedPolicyItemDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AcceptedPolicyItemDto)
  policyConsents?: AcceptedPolicyItemDto[];

  @ApiPropertyOptional({ example: 'consent-1734080000000' })
  @IsOptional()
  @Transform(trimStringTransform)
  @IsString()
  @MaxLength(128)
  idempotencyKey?: string;
}

export class UpdateLocationDto {
  @ApiPropertyOptional({ example: 19.076 })
  @IsOptional()
  @Transform(emptyToUndefined)
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number;

  @ApiPropertyOptional({ example: 72.8777 })
  @IsOptional()
  @Transform(emptyToUndefined)
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number;

  @ApiPropertyOptional({ example: 'Mumbai' })
  @Transform(emptyToUndefined)
  @IsString()
  @MaxLength(100)
  @IsOptional()
  city?: string;

  @ApiPropertyOptional({ example: 'Bandra West, Mumbai' })
  @Transform(emptyToUndefined)
  @IsString()
  @MaxLength(250)
  @IsOptional()
  address?: string;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @Transform(strictBooleanTransform)
  @IsBoolean()
  permissionGranted?: boolean;

  @ApiPropertyOptional({ example: false })
  @IsOptional()
  @Transform(strictBooleanTransform)
  @IsBoolean()
  skipped?: boolean;
}

export class UpdateInterestsDto {
  @ApiPropertyOptional({ type: [String], example: ['Coffee', 'Music', 'Travel'] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  interests: string[];
}
