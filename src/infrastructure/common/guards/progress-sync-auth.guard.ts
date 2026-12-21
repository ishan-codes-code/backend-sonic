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

    // Normal access tokens keep working. Only a verification failure falls
    // through to history-token verification; lookup errors propagate.
    let accessPayload: any;
    try {
      accessPayload = await this.jwtService.verifyAsync(token, {
        secret: this.configService.get<string>('jwt.accessSecret'),
      });
    } catch {
      accessPayload = undefined;
    }
    if (accessPayload?.purpose !== 'progress-sync' && accessPayload?.sub) {
      const user = await this.authUsersService.findById(accessPayload.sub);
      if (!user) {
        throw new UnauthorizedException('Authentication invalid');
      }
      request.user = { ...user, sessionId: accessPayload.sessionId };
      return true;
    }

    // History-only tokens: signature, expiry, purpose plus live session.
    const historySecret = this.configService.get<string>('jwt.historySecret');
    if (!historySecret) {
      throw new UnauthorizedException('Authentication invalid');
    }
    let historyPayload: any;
    try {
      historyPayload = await this.jwtService.verifyAsync(token, {
        secret: historySecret,
      });
    } catch {
      throw new UnauthorizedException('Authentication invalid');
    }
    if (historyPayload?.purpose !== 'progress-sync') {
      throw new UnauthorizedException('Authentication invalid');
    }
    if (!historyPayload?.sub || !historyPayload?.sessionId) {
      throw new UnauthorizedException('Authentication invalid');
    }
    const session = await this.authSessionsService.findById(
      historyPayload.sessionId,
    );
    if (
      !session ||
      session.userId !== historyPayload.sub ||
      session.expiresAt < new Date()
    ) {
      throw new UnauthorizedException('Authentication invalid');
    }
    const user = await this.authUsersService.findById(historyPayload.sub);
    if (!user) {
      throw new UnauthorizedException('Authentication invalid');
    }
    request.user = { ...user, sessionId: historyPayload.sessionId };
    return true;
  }
}
