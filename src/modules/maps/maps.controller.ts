import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { MapsService } from './maps.service';
import {
  ComputeRouteDto,
  ComputeRouteMatrixDto,
  ForwardGeocodeDto,
  PlaceDetailsDto,
  PlacesQueryDto,
  ReverseGeocodeDto,
} from './dto/maps.dto';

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
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Places API (New) autocomplete proxy with sessionToken, field mask & quota guard' })
  autocomplete(@Body() dto: PlacesQueryDto) {
    return this.mapsService.autocompletePlaces(dto);
  }

  @Post('places/search')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @ApiOperation({ summary: 'Places API (New) text search proxy (cached & quota-guarded)' })
  search(@Body() dto: PlacesQueryDto) {
    return this.mapsService.searchPlaces(dto);
  }

  @Post('places/details')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Places API (New) Place Details proxy (minimal field mask + sessionToken)' })
  placeDetails(@Body() dto: PlaceDetailsDto) {
    return this.mapsService.getPlaceDetails(dto);
  }

  @Get('geocode/forward')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @ApiOperation({ summary: 'Geocoding API v4 forward address lookup' })
  forwardGeocode(@Query() dto: ForwardGeocodeDto) {
    return this.mapsService.geocodeAddress(dto.address);
  }

  @Get('geocode/reverse')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @ApiOperation({ summary: 'Geocoding API v4 reverse lookup (lat/lng → address)' })
  reverseGeocode(@Query() dto: ReverseGeocodeDto) {
    return this.mapsService.reverseGeocode(dto.lat, dto.lng);
  }

  @Post('routes')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @ApiOperation({ summary: 'Routes API v2 computeRoutes proxy (honest straight-line fallback on failure)' })
  computeRoute(@Body() dto: ComputeRouteDto) {
    return this.mapsService.computeRoute(dto);
  }

  @Post('routes/matrix')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Routes API v2 computeRouteMatrix proxy (capped pairs, straight-line fallback on failure)' })
  computeRouteMatrix(@Body() dto: ComputeRouteMatrixDto) {
    return this.mapsService.computeRouteMatrix(dto);
  }
}
