import { Controller, Get, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../infrastructure/common/guards/jwt-auth.guard';
import { GetCurrentUser } from '../../infrastructure/common/decorators/get-current-user.decorator';
import { HomeService } from './home.service';

@Controller('home')
@UseGuards(JwtAuthGuard)
export class HomeController {
  constructor(private readonly homeService: HomeService) {}

  @Get('on-repeat')
  async getOnRepeat(@GetCurrentUser() user: any) {
    return this.homeService.getOnRepeat(user.id);
  }

  @Get('rediscover')
  async getRediscover(@GetCurrentUser() user: any) {
    return this.homeService.getRediscover(user.id);
  }

  @Get('artist-mix')
  async getArtistMix(@GetCurrentUser() user: any) {
    return this.homeService.getArtistMix(user.id);
  }

  @Get('because-you-played')
  async getBecauseYouPlayed(@GetCurrentUser() user: any) {
    return this.homeService.getBecauseYouPlayed(user.id);
  }
}
