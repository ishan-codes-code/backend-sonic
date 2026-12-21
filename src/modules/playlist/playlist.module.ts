import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { PlaylistController } from './playlist.controller';
import { PlaylistService } from './playlist.service';
import { PlaylistRepository } from './playlist.repository';
import { SharingService } from './sharing.service';
import { PlaybackSessionModule } from '../playback-session/playback-session.module';
import { SongsModule } from '../song/songs.module';
import { R2Module } from '../../infrastructure/r2/r2.module';

@Module({
  imports: [PlaybackSessionModule, SongsModule, R2Module, HttpModule],
  controllers: [PlaylistController],
  providers: [PlaylistService, PlaylistRepository, SharingService],
  exports: [PlaylistService],
})
export class PlaylistModule { }
