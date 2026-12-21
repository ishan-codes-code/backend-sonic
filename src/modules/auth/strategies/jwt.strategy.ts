import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { AuthUsersService } from '../auth-users.service';
import { JwtPayload } from '../auth.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    private readonly configService: ConfigService,
    private readonly authUsersService: AuthUsersService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey:
        configService.get<string>('jwt.accessSecret') || 'super-secret-access',
    });
  }

  async validate(payload: JwtPayload & { purpose?: string }) {
    if ((payload as any)?.purpose === 'progress-sync') {
      throw new UnauthorizedException();
    }
    const user = await this.authUsersService.findById(payload.sub);
    if (!user) {
      throw new UnauthorizedException();
    }
    return { ...user, sessionId: (payload as any)?.sessionId };
  }
}
