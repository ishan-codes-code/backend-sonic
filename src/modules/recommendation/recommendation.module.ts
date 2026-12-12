import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { YtMusicService } from '../../services/ytmusic.service';
import { RecommendationController } from './recommendation.controller';
import { RecommendationService } from './recommendation.service';
import { ListeningModule } from '../listening/listening.module';
import { SongCatalogService } from '../song/song-catalog.service';

@Module({
  imports: [HttpModule, ListeningModule],
  controllers: [RecommendationController],
  providers: [YtMusicService, RecommendationService, SongCatalogService],
  exports: [RecommendationService, SongCatalogService],
})
export class RecommendationModule {}
