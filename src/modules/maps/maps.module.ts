import { Module } from '@nestjs/common';
import { MapsController } from './maps.controller';
import { MapsService } from './maps.service';
import { MapsCacheService } from './maps-cache.service';
import { GoogleGeocodingAdapter } from './adapters/google-geocoding.adapter';
import { GooglePlacesAdapter } from './adapters/google-places.adapter';
import { GoogleRoutesAdapter } from './adapters/google-routes.adapter';

@Module({
  controllers: [MapsController],
  providers: [
    MapsCacheService,
    GoogleGeocodingAdapter,
    GooglePlacesAdapter,
    GoogleRoutesAdapter,
    MapsService,
  ],
  exports: [MapsService],
})
export class MapsModule {}
