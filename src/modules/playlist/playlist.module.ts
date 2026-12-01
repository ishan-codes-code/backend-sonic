import { Module } from '@nestjs/common';
import { PlaylistController } from './playlist.controller';
import { PlaylistService } from './playlist.service';
import { PlaylistRepository } from './playlist.repository';
import { PlaybackSessionModule } from '../playback-session/playback-session.module';
import { SongsModule } from '../song/songs.module';
import { R2Module } from '../../infrastructure/r2/r2.module';

@Module({
  imports: [PlaybackSessionModule, SongsModule, R2Module],
  controllers: [PlaylistController],
  providers: [PlaylistService, PlaylistRepository],
  exports: [PlaylistService],
})
export class PlaylistModule { }
