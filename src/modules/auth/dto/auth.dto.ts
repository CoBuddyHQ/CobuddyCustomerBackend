import { IsString, IsNotEmpty, Matches, IsOptional, Length, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';
import { trimStringTransform } from '../../../common/utils/field-validation.util';

export class SendOtpDto {
  @ApiProperty({ example: '+919876543210' })
  @Transform(trimStringTransform)
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  @Matches(/^\+?[0-9\s().-]{10,20}$/, { message: 'Invalid phone number format' })
  phone: string;

  @ApiProperty({ example: '+91', required: false })
  @Transform(trimStringTransform)
  @IsString()
  @IsOptional()
  @Matches(/^\+\d{1,4}$/, { message: 'Invalid country code format' })
  countryCode?: string;
}

export class VerifyOtpDto {
  @ApiProperty({ example: '+919876543210' })
  @Transform(trimStringTransform)
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  phone: string;

  @ApiProperty({ example: '123456', required: false })
  @Transform(trimStringTransform)
  @IsString()
  @IsOptional()
  @Matches(/^\d{6}$/, { message: 'OTP must be a 6-digit numeric code.' })
  otp?: string;

  @ApiProperty({ required: false, description: 'MSG91 widget verified access token' })
  @Transform(trimStringTransform)
  @IsString()
  @IsOptional()
  @Length(1, 8192)
  msg91AccessToken?: string;
}

export class LogoutDto {
  @ApiProperty({ required: false })
  @Transform(trimStringTransform)
  @IsString()
  @IsOptional()
  refreshToken?: string;
}

export class RefreshTokenDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  refreshToken: string;
}
