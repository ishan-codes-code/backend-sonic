import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import { AuthUsersService } from './auth-users.service';
import { AuthSessionsService } from './auth-sessions.service';
import { SignupDto } from './dto/signup.dto';
import { LoginDto } from './dto/login.dto';
import { RefreshDto } from './dto/refresh.dto';
import { PlaylistService } from '../playlist/playlist.service';
import { verifySetupToken } from '../../infrastructure/config/runtime-config';

export interface JwtPayload {
  sub: string;
  email: string;
  sessionId?: string;
}

export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function isBcryptHash(hash: string): boolean {
  return hash.startsWith('$2');
}

function shaMatches(token: string, expectedHex: string): boolean {
  const actual = Buffer.from(hashRefreshToken(token));
  const expected = Buffer.from(expectedHex);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

@Injectable()
export class AuthService {
  constructor(
    private readonly authUsersService: AuthUsersService,
    private readonly authSessionsService: AuthSessionsService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly playlistService: PlaylistService,
  ) {}

  async signup(signupDto: SignupDto) {
    const existingUser = await this.authUsersService.findByEmail(signupDto.email);
    if (existingUser) {
      throw new BadRequestException('User with this email already exists');
    }

    // The server alone decides role and approval. A present setup token must
    // be valid to create an admin; an invalid token never falls back to a
    // normal signup.
    let isAdmin = false;
    if (signupDto.setupToken !== undefined) {
      if (!verifySetupToken(signupDto.setupToken)) {
        throw new BadRequestException('Invalid setup token.');
      }
      isAdmin = true;
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(signupDto.password, salt);

    const newUser = await this.authUsersService.create({
      name: signupDto.name,
      email: signupDto.email,
      passwordHash,
      role: isAdmin ? 'admin' : 'user',
      emailVerified: isAdmin,
    });

    // 2. Create favorites playlist
    const favorites = await this.playlistService.createFavoritesPlaylist(
      newUser.id,
    );

    // 3. Save playlist ID in user
    await this.authUsersService.updateFavoritesPlaylistId(
      newUser.id,
      favorites.id,
    );

    return {
      message: isAdmin
        ? 'Admin account created. You can log in.'
        : 'Account created. Waiting for admin approval.',
    };
  }

  async login(loginDto: LoginDto) {
    const user = await this.authUsersService.findByEmail(loginDto.email);
    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // Check the password before approval so a wrong password does not reveal
    // that an account is pending.
    const isPasswordValid = await bcrypt.compare(
      loginDto.password,
      user.passwordHash,
    );
    if (!isPasswordValid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    if (!user.emailVerified) {
      throw new UnauthorizedException(
        'Waiting for admin approval. Ask your server admin.',
      );
    }

    return this.generateAuthParams(user.id, user.email);
  }

  async refresh(refreshDto: RefreshDto) {
    let payloadSignature: any;
    try {
      payloadSignature = this.jwtService.verify(refreshDto.refreshToken, {
        secret: this.configService.get<string>('jwt.refreshSecret'),
      });
    } catch (e) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const sessionId = payloadSignature?.sessionId;
    if (!sessionId) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const session = await this.authSessionsService.findById(sessionId);
    if (!session) {
      throw new UnauthorizedException('Session not found');
    }

    if (session.expiresAt < new Date()) {
      await this.authSessionsService.delete(session.id);
      throw new UnauthorizedException('Refresh token expired');
    }

    const previousHash = session.refreshTokenHash;
    const isRefreshTokenValid = isBcryptHash(previousHash)
      ? await bcrypt.compare(refreshDto.refreshToken, previousHash)
      : shaMatches(refreshDto.refreshToken, previousHash);
    if (!isRefreshTokenValid) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const user = await this.authUsersService.findById(session.userId);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    // Rotate in place, keeping the session ID. The conditional update makes
    // concurrent refreshes with the same token resolve to a single winner.
    const refreshSecret = this.configService.get<string>('jwt.refreshSecret');
    const refreshExpiresIn = this.configService.get<string>(
      'jwt.refreshExpiresIn',
    );
    const refreshToken = await this.jwtService.signAsync(
      {
        sub: user.id,
        email: user.email,
        sessionId: session.id,
        jti: randomUUID(),
      },
      { secret: refreshSecret, expiresIn: refreshExpiresIn as any },
    );
    const decodedRefresh = this.jwtService.decode(refreshToken) as any;
    const expiresAt = new Date(decodedRefresh.exp * 1000);
    const updated = await this.authSessionsService.updateHashIfMatches(
      session.id,
      previousHash,
      hashRefreshToken(refreshToken),
      expiresAt,
    );
    if (!updated) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const accessSecret = this.configService.get<string>('jwt.accessSecret');
    const accessExpiresIn = this.configService.get<string>(
      'jwt.accessExpiresIn',
    );
    const accessToken = await this.jwtService.signAsync(
      { sub: user.id, email: user.email, sessionId: session.id },
      { secret: accessSecret, expiresIn: accessExpiresIn as any },
    );

    return { accessToken, refreshToken };
  }

  async logout(sessionId: string) {
    if (!sessionId) return { message: 'Logged out successfully' };
    await this.authSessionsService.delete(sessionId);
    return { message: 'Logged out successfully' };
  }

  async createHistoryToken(userId: string, sessionId?: string) {
    if (!sessionId) {
      throw new UnauthorizedException('Session required');
    }
    const session = await this.authSessionsService.findById(sessionId);
    if (
      !session ||
      session.userId !== userId ||
      session.expiresAt < new Date()
    ) {
      throw new UnauthorizedException('Invalid session');
    }
    const historySecret = this.configService.get<string>('jwt.historySecret');
    if (!historySecret) {
      throw new InternalServerErrorException('History token unavailable');
    }
    const historyToken = await this.jwtService.signAsync(
      { sub: userId, sessionId, purpose: 'progress-sync' },
      { secret: historySecret, expiresIn: '30d' as any },
    );
    return { historyToken };
  }

  private async generateAuthParams(userId: string, email: string) {
    const accessSecret = this.configService.get<string>('jwt.accessSecret');
    const accessExpiresIn = this.configService.get<string>(
      'jwt.accessExpiresIn',
    );

    const refreshSecret = this.configService.get<string>('jwt.refreshSecret');
    const refreshExpiresIn = this.configService.get<string>(
      'jwt.refreshExpiresIn',
    );

    const sessionId = randomUUID();
    const refreshToken = await this.jwtService.signAsync(
      { sub: userId, email, sessionId, jti: randomUUID() },
      { secret: refreshSecret, expiresIn: refreshExpiresIn as any },
    );

    const decodedRefresh = this.jwtService.decode(refreshToken) as any;
    const expiresAt = new Date(decodedRefresh.exp * 1000);

    await this.authSessionsService.create({
      id: sessionId,
      userId,
      refreshTokenHash: hashRefreshToken(refreshToken),
      expiresAt,
    });

    const accessToken = await this.jwtService.signAsync(
      { sub: userId, email, sessionId },
      { secret: accessSecret, expiresIn: accessExpiresIn as any },
    );

    return {
      accessToken,
      refreshToken,
    };
  }
}
