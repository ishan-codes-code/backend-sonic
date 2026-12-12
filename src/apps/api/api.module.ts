import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { APP_GUARD } from '@nestjs/core';
import configuration from '../../infrastructure/config/configuration';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { R2Module } from '../../infrastructure/r2/r2.module';
import { AuthModule } from '../../modules/auth/auth.module';
import { SongsApiModule } from '../../modules/song/songs-api.module';
import { SongsModule } from '../../modules/song/songs.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PlaylistModule } from '../../modules/playlist/playlist.module';
import { RecommendationModule } from '../../modules/recommendation/recommendation.module';
import { SearchModule } from '../../modules/search/search.module';
import { DiscoveryModule } from '../../modules/discovery/discovery.module';
import { ListeningModule } from '../../modules/listening/listening.module';
import { HomeModule } from '../../modules/home/home.module';
import { HealthController } from './health.controller';
import { SetupController } from './setup.controller';
import { AdminStorageController } from './admin-storage.controller';
import { AdminSongsController } from './admin-songs.controller';
import { AdminSongsService } from './admin-songs.service';
import { AdminUsersController } from './admin-users.controller';
import { AdminUsersService } from './admin-users.service';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
    }),
    ThrottlerModule.forRoot([
      {
        ttl: 60000,
        limit: 60,
      },
    ]),
    DatabaseModule,
    R2Module,
    AuthModule,
    SongsApiModule,
    SongsModule,
    PlaylistModule,
    SearchModule,
    RecommendationModule,
    DiscoveryModule,
    ListeningModule,
    HomeModule,
  ],
  controllers: [
    AppController,
    HealthController,
    SetupController,
    AdminStorageController,
    AdminSongsController,
    AdminUsersController,
  ],
  providers: [
    AppService,
    AdminSongsService,
    AdminUsersService,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class ApiModule {}
