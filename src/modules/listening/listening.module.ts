import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ListeningController } from './listening.controller';
import { ListeningService } from './listening.service';
import { AuthSessionsService } from '../auth/auth-sessions.service';
import { AuthUsersService } from '../auth/auth-users.service';
import { ProgressSyncAuthGuard } from '../../infrastructure/common/guards/progress-sync-auth.guard';

@Module({
  imports: [JwtModule.register({})],
  controllers: [ListeningController],
  providers: [
    ListeningService,
    AuthSessionsService,
    AuthUsersService,
    ProgressSyncAuthGuard,
  ],
  exports: [ListeningService],
})
export class ListeningModule {}
