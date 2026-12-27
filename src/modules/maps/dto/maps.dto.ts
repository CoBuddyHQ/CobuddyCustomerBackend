import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class PlacesQueryDto {
  @ApiProperty()
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  query: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(500)
  @Max(50_000)
  radiusMeters?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @Max(10)
  maxResults?: number;

  @ApiPropertyOptional({ description: 'Client-generated Places API (New) autocomplete session token' })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  sessionToken?: string;
}

export class PlaceDetailsDto {
  @ApiProperty()
  @IsString()
  @MinLength(2)
  @MaxLength(256)
  placeId: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(128)
  sessionToken?: string;
}

export class ForwardGeocodeDto {
  @ApiProperty()
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  address: string;
}

export class ReverseGeocodeDto {
  @ApiProperty()
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat: number;

  @ApiProperty()
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng: number;
}

export class LatLngPointDto {
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude: number;

  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude: number;
}

export class ComputeRouteDto {
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  originLat: number;

  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  originLng: number;

  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  destLat: number;

  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  destLng: number;

  @IsOptional()
  @IsIn(['DRIVE', 'WALK', 'TRANSIT'])
  travelMode?: 'DRIVE' | 'WALK' | 'TRANSIT';
}

export class ComputeRouteMatrixDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => LatLngPointDto)
  origins: LatLngPointDto[];

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => LatLngPointDto)
  destinations: LatLngPointDto[];

  @IsOptional()
  @IsIn(['DRIVE', 'WALK', 'TRANSIT'])
  travelMode?: 'DRIVE' | 'WALK' | 'TRANSIT';
}
