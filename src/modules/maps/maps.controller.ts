import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsNumber, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { MapsService } from './maps.service';

class PlacesQueryDto {
  @IsString()
  query: string;

  @IsOptional() @Type(() => Number) @IsNumber() @Min(-90) @Max(90)
  lat?: number;

  @IsOptional() @Type(() => Number) @IsNumber() @Min(-180) @Max(180)
  lng?: number;

  @IsOptional() @Type(() => Number) @IsNumber() @Min(500) @Max(50000)
  radiusMeters?: number;

  @IsOptional() @Type(() => Number) @IsNumber() @Min(1) @Max(10)
  maxResults?: number;
}

class ComputeRouteDto {
  @Type(() => Number) @IsNumber() @Min(-90) @Max(90)
  originLat: number;

  @Type(() => Number) @IsNumber() @Min(-180) @Max(180)
  originLng: number;

  @Type(() => Number) @IsNumber() @Min(-90) @Max(90)
  destLat: number;

  @Type(() => Number) @IsNumber() @Min(-180) @Max(180)
  destLng: number;

  @IsOptional() @IsIn(['DRIVE', 'WALK', 'TRANSIT'])
  travelMode?: 'DRIVE' | 'WALK' | 'TRANSIT';
}

@ApiTags('Maps')
@ApiBearerAuth('customer-jwt')
@UseGuards(JwtAuthGuard)
@Controller('maps')
export class MapsController {
  constructor(private readonly mapsService: MapsService) {}

  @Get('status')
  @ApiOperation({ summary: 'Get Google Maps proxy status and remaining daily quota (never returns API key)' })
  getStatus() {
    return this.mapsService.getStatus();
  }

  @Post('places/autocomplete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Places API (New) autocomplete proxy (cached & quota-guarded)' })
  autocomplete(@Body() dto: PlacesQueryDto) {
    return this.mapsService.autocompletePlaces(dto);
  }

  @Post('places/search')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Places API (New) text search proxy (cached & quota-guarded)' })
  search(@Body() dto: PlacesQueryDto) {
    return this.mapsService.searchPlaces(dto);
  }

  @Get('geocode/forward')
  @ApiOperation({ summary: 'Geocoding API v4 forward address lookup' })
  forwardGeocode(@Query('address') address: string) {
    return this.mapsService.geocodeAddress(address);
  }

  @Get('geocode/reverse')
  @ApiOperation({ summary: 'Geocoding API v4 reverse lookup (lat/lng → address)' })
  reverseGeocode(@Query('lat') lat: string, @Query('lng') lng: string) {
    return this.mapsService.reverseGeocode(Number(lat), Number(lng));
  }

  @Post('routes')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Routes API v2 computeRoutes proxy (polyline + distance + ETA)' })
  computeRoute(@Body() dto: ComputeRouteDto) {
    return this.mapsService.computeRoute(dto);
  }
}
