import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AuthSessionsService } from '../../../modules/auth/auth-sessions.service';
import { AuthUsersService } from '../../../modules/auth/auth-users.service';

@Injectable()
export class ProgressSyncAuthGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly authUsersService: AuthUsersService,
    private readonly authSessionsService: AuthSessionsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const header: string | undefined = request?.headers?.authorization;
    const token = header?.startsWith('Bearer ')
      ? header.slice(7).trim()
      : undefined;
    if (!token) {
      throw new UnauthorizedException('Authentication invalid');
    }

    // Normal access tokens keep working.
    try {
      const payload: any = await this.jwtService.verifyAsync(token, {
        secret: this.configService.get<string>('jwt.accessSecret'),
      });
      if (payload?.purpose !== 'progress-sync' && payload?.sub) {
        const user = await this.authUsersService.findById(payload.sub);
        if (user) {
          request.user = { ...user, sessionId: payload.sessionId };
          return true;
        }
      }
    } catch {
      // Fall through to history-token verification.
    }

    // History-only tokens: signature, expiry, purpose plus live session.
    try {
      const historySecret = this.configService.get<string>('jwt.historySecret');
      if (!historySecret) {
        throw new UnauthorizedException('Authentication invalid');
      }
      const payload: any = await this.jwtService.verifyAsync(token, {
        secret: historySecret,
      });
      if (payload?.purpose !== 'progress-sync') {
        throw new UnauthorizedException('Authentication invalid');
      }
      if (!payload?.sub || !payload?.sessionId) {
        throw new UnauthorizedException('Authentication invalid');
      }
      const session = await this.authSessionsService.findById(
        payload.sessionId,
      );
      if (
        !session ||
        session.userId !== payload.sub ||
        session.expiresAt < new Date()
      ) {
        throw new UnauthorizedException('Authentication invalid');
      }
      const user = await this.authUsersService.findById(payload.sub);
      if (!user) {
        throw new UnauthorizedException('Authentication invalid');
      }
      request.user = { ...user, sessionId: payload.sessionId };
      return true;
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      throw new UnauthorizedException('Authentication invalid');
    }
  }
}
