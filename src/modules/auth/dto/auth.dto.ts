import { IsString, IsNotEmpty, Matches, IsOptional, Length } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class SendOtpDto {
  @ApiProperty({ example: '+919876543210' })
  @IsString()
  @IsNotEmpty()
  phone: string;

  @ApiProperty({ example: '+91', required: false })
  @IsString()
  @IsOptional()
  countryCode?: string;
}

export class VerifyOtpDto {
  @ApiProperty({ example: '+919876543210' })
  @IsString()
  @IsNotEmpty()
  phone: string;

  @ApiProperty({ example: '123456', required: false })
  @IsString()
  @IsOptional()
  @Length(6, 8)
  otp?: string;

  @ApiProperty({ required: false, description: 'MSG91 widget verified access token' })
  @IsString()
  @IsOptional()
  msg91AccessToken?: string;
}

export class RefreshTokenDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  refreshToken: string;
}
