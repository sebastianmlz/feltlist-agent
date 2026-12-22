import { Module } from '@nestjs/common';
import { CatalogService } from './catalog.service';
import { DeezerClient } from './deezer.client';
import { ItunesClient } from './itunes.client';

@Module({
  providers: [DeezerClient, ItunesClient, CatalogService],
  exports: [DeezerClient, ItunesClient, CatalogService],
})
export class CatalogModule {}
