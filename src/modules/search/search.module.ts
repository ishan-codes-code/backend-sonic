import { Module } from '@nestjs/common';
import { SearchController } from './search.controller';
import { SearchService } from './search.service';
import { YtMusicService } from '../../services/ytmusic.service';

@Module({
  controllers: [SearchController],
  providers: [SearchService, YtMusicService],
})
export class SearchModule {}
