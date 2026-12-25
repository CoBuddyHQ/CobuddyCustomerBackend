import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Transform } from 'class-transformer';

const trimToUndefined = ({ value }: { value: unknown }) => {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') {
    const t = value.trim();
    return t === '' ? undefined : t;
  }
  return value;
};

export class CreateProfileChangeRequestDto {
  @Transform(trimToUndefined)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  @IsOptional()
  name?: string;

  @Transform(trimToUndefined)
  @IsString()
  @Matches(/^\d{2}\/\d{2}\/\d{4}$/, { message: 'Date of birth must use DD/MM/YYYY format.' })
  @IsOptional()
  dob?: string;

  @Transform(trimToUndefined)
  @IsString()
  @IsIn(['Male', 'Female', 'Other', 'Man', 'Woman', 'Non-binary', 'Prefer not to say'])
  @IsOptional()
  gender?: string;

  @Transform(trimToUndefined)
  @IsString()
  @MaxLength(1024)
  @Matches(/^(https?:\/\/|\/uploads\/|\/api\/v1\/)/i, { message: 'Invalid photo URL format.' })
  @IsOptional()
  photoUrl?: string;

  @Transform(trimToUndefined)
  @IsString()
  @MaxLength(500)
  @IsOptional()
  reason?: string;
}

export class ProfileChangeDecisionDto {
  @IsString()
  @IsNotEmpty()
  @IsIn(['APPROVED', 'REJECTED', 'approved', 'rejected'])
  status!: string;

  @Transform(trimToUndefined)
  @IsString()
  @MaxLength(500)
  @IsOptional()
  reviewNotes?: string;

  @Transform(trimToUndefined)
  @IsString()
  @MaxLength(120)
  @IsOptional()
  reviewedByStaffId?: string;

  @Transform(trimToUndefined)
  @IsString()
  @MaxLength(120)
  @IsOptional()
  reviewedByName?: string;

  @Transform(trimToUndefined)
  @IsString()
  @IsIn(['pending_review', 'not_configured', 'matched', 'mismatch'])
  @IsOptional()
  faceMatchStatus?: string;
}
