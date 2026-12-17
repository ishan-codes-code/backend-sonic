import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { PlaybackSessionModule } from '../playback-session/playback-session.module';
import { R2Module } from '../../infrastructure/r2/r2.module';
import { SongCatalogService } from './song-catalog.service';

import { SongFilesService } from './song-files.service';
import { SongJobsService } from './song-jobs.service';
import { SongProcessorService } from './song-processor.service';
import { SongStreamService } from './song-stream.service';
import { SongsService } from './songs.service';
import { ArtistService } from './artist.service';
import { LyricsService } from './lyrics.service';
import { LrclibClientService } from './lrclib-client.service';
import { YoutubeModule } from '../youtube/youtube.module';

@Module({
  imports: [HttpModule, R2Module, YoutubeModule, PlaybackSessionModule],
  providers: [
    SongsService,
    SongCatalogService,
    SongFilesService,
    SongJobsService,
    SongProcessorService,
    SongStreamService,
    ArtistService,
    LyricsService,
    LrclibClientService,
  ],
  exports: [
    SongsService,
    SongCatalogService,
    SongFilesService,
    SongJobsService,
    SongProcessorService,
    SongStreamService,
    ArtistService,
    LyricsService,
    LrclibClientService,
  ],
})
export class SongsModule {}
