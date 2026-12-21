import { Module } from '@nestjs/common';
import { RecommendationModule } from '../recommendation/recommendation.module';
import { HomeController } from './home.controller';
import { HomeService } from './home.service';

@Module({
  imports: [RecommendationModule],
  controllers: [HomeController],
  providers: [HomeService],
})
export class HomeModule {}
