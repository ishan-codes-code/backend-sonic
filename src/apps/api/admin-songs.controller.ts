import { Controller, Delete, Get, Param, UseGuards } from '@nestjs/common';
import { AdminGuard } from '../../infrastructure/common/guards/admin.guard';
import { JwtAuthGuard } from '../../infrastructure/common/guards/jwt-auth.guard';
import { AdminSongsService } from './admin-songs.service';

/**
 * Admin storage inventory: which song files use space and deletion to free
 * it. Full API only (registered in ApiModule, not SetupModule); every route
 * needs login plus the admin role. Deletes files only, never database rows.
 */
@Controller('admin')
@UseGuards(JwtAuthGuard, AdminGuard)
export class AdminSongsController {
  constructor(private readonly adminSongsService: AdminSongsService) {}

  @Get('songs')
  listSongs() {
    return this.adminSongsService.listSongs();
  }

  @Delete('songs/:youtubeId')
  deleteSong(@Param('youtubeId') youtubeId: string) {
    return this.adminSongsService.deleteSong(youtubeId);
  }
}
