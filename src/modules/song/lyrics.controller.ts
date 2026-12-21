import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../infrastructure/common/guards/jwt-auth.guard';
import { LyricsService } from './lyrics.service';

@Controller()
export class LyricsController {
  constructor(private readonly lyricsService: LyricsService) {}

  @UseGuards(JwtAuthGuard)
  @Get('songs/:id/lyrics')
  async getLyrics(@Param('id', ParseUUIDPipe) id: string) {
    return this.lyricsService.getLyrics(id);
  }

  // Also served under the singular prefix used by SongsController.
  @UseGuards(JwtAuthGuard)
  @Get('song/:id/lyrics')
  async getLyricsBySongPrefix(@Param('id', ParseUUIDPipe) id: string) {
    return this.lyricsService.getLyrics(id);
  }
}
