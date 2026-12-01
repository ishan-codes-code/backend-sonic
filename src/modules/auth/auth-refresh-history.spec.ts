import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { AuthService, hashRefreshToken } from './auth.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { ProgressSyncAuthGuard } from '../../infrastructure/common/guards/progress-sync-auth.guard';

const ACCESS_SECRET = 'test-access-secret-0123456789';
const REFRESH_SECRET = 'test-refresh-secret-0123456789';
const HISTORY_SECRET = 'test-history-secret-0123456789';

function createConfigService(
  overrides: Record<string, string | undefined> = {},
) {
  const values: Record<string, string | undefined> = {
    'jwt.accessSecret': ACCESS_SECRET,
    'jwt.refreshSecret': REFRESH_SECRET,
    'jwt.historySecret': HISTORY_SECRET,
    'jwt.accessExpiresIn': '15m',
    'jwt.refreshExpiresIn': '30d',
    ...overrides,
  };
  return { get: (key: string) => values[key] } as any;
}

function createUserStore() {
  const byId = new Map<string, any>();
  const byEmail = new Map<string, any>();
  return {
    byId,
    byEmail,
    service: {
      async create(user: any) {
        const id = randomUUID();
        const row = { id, emailVerified: false, ...user };
        byId.set(id, row);
        byEmail.set(row.email, row);
        return row;
      },
      async findByEmail(email: string) {
        return byEmail.get(email);
      },
      async findById(id: string) {
        return byId.get(id);
      },
      async updateFavoritesPlaylistId() {},
    } as any,
  };
}

function createSessionStore() {
  const byId = new Map<string, any>();
  return {
    byId,
    service: {
      async create(session: any) {
        const id = session.id ?? randomUUID();
        const row = { id, createdAt: new Date(), ...session, id };
        byId.set(id, row);
        return row;
      },
      async findById(id: string) {
        return byId.get(id);
      },
      async delete(id: string) {
        byId.delete(id);
      },
      async deleteAllForUser(userId: string) {
        for (const [id, row] of byId) {
          if (row.userId === userId) byId.delete(id);
        }
      },
      async updateHashIfMatches(
        id: string,
        oldHash: string,
        newHash: string,
        expiresAt: Date,
      ) {
        const current = byId.get(id);
        if (!current || current.refreshTokenHash !== oldHash) return false;
        byId.set(id, { ...current, refreshTokenHash: newHash, expiresAt });
        return true;
      },
    } as any,
  };
}

function createHarness(historySecret: string | undefined = HISTORY_SECRET) {
  const users = createUserStore();
  const sessions = createSessionStore();
  const jwtService = new JwtService({} as any);
  const configService = createConfigService(
    historySecret === undefined
      ? { 'jwt.historySecret': undefined }
      : { 'jwt.historySecret': historySecret },
  );
  const playlistService = {
    createFavoritesPlaylist: async () => ({ id: randomUUID() }),
  } as any;
  const authService = new AuthService(
    users.service,
    sessions.service,
    jwtService,
    configService,
    playlistService,
  );
  return { users, sessions, jwtService, configService, authService };
}

async function createVerifiedUser(harness: ReturnType<typeof createHarness>) {
  const passwordHash = await bcrypt.hash('password-123', 10);
  const user = await harness.users.service.create({
    name: 'Test',
    email: `test-${randomUUID()}@example.com`,
    passwordHash,
    emailVerified: true,
  });
  return { user, password: 'password-123' };
}

function guardContext(token?: string) {
  const request: any = { headers: {}, user: undefined };
  if (token) request.headers.authorization = `Bearer ${token}`;
  return {
    request,
    context: { switchToHttp: () => ({ getRequest: () => request }) } as any,
  };
}

describe('auth refresh with stable session id', () => {
  it('login creates a working session', async () => {
    const h = createHarness();
    const { user, password } = await createVerifiedUser(h);

    const result = await h.authService.login({
      email: user.email,
      password,
    } as any);

    expect(result.accessToken).toBeDefined();
    expect(result.refreshToken).toBeDefined();

    const access = h.jwtService.decode(result.accessToken) as any;
    const refresh = h.jwtService.decode(result.refreshToken) as any;
    expect(access.sub).toBe(user.id);
    expect(access.sessionId).toBeDefined();
    expect(refresh.sub).toBe(user.id);
    expect(refresh.sessionId).toBe(access.sessionId);
    expect(refresh.jti).toBeDefined();

    const session = await h.sessions.service.findById(refresh.sessionId);
    expect(session).toBeDefined();
    expect(session.userId).toBe(user.id);
    expect(session.refreshTokenHash).not.toMatch(/^\$2/);
    expect(session.refreshTokenHash).toBe(
      hashRefreshToken(result.refreshToken),
    );
    expect(session.expiresAt.getTime()).toBeGreaterThan(Date.now());

    // Only one row inserted, no placeholder leftovers.
    expect(h.sessions.byId.size).toBe(1);
  });

  it('refresh keeps the session ID', async () => {
    const h = createHarness();
    const { user, password } = await createVerifiedUser(h);
    const first = await h.authService.login({
      email: user.email,
      password,
    } as any);
    const firstRefresh = h.jwtService.decode(first.refreshToken) as any;

    const second = await h.authService.refresh({
      refreshToken: first.refreshToken,
    } as any);
    const secondRefresh = h.jwtService.decode(second.refreshToken) as any;
    const secondAccess = h.jwtService.decode(second.accessToken) as any;

    expect(secondRefresh.sessionId).toBe(firstRefresh.sessionId);
    expect(secondAccess.sessionId).toBe(firstRefresh.sessionId);
    expect(second.refreshToken).not.toBe(first.refreshToken);
    expect(secondRefresh.jti).toBeDefined();
    expect(secondRefresh.jti).not.toBe(firstRefresh.jti);

    const session = await h.sessions.service.findById(firstRefresh.sessionId);
    expect(session.refreshTokenHash).toBe(
      hashRefreshToken(second.refreshToken),
    );
    expect(h.sessions.byId.size).toBe(1);
  });

  it('rejects the old refresh token and keeps the current session', async () => {
    const h = createHarness();
    const { user, password } = await createVerifiedUser(h);
    const first = await h.authService.login({
      email: user.email,
      password,
    } as any);
    const firstDecoded = h.jwtService.decode(first.refreshToken) as any;

    const second = await h.authService.refresh({
      refreshToken: first.refreshToken,
    } as any);

    // Old token for the same session is rejected.
    await expect(
      h.authService.refresh({ refreshToken: first.refreshToken } as any),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    // Current session remains and still matches the new token.
    const session = await h.sessions.service.findById(firstDecoded.sessionId);
    expect(session).toBeDefined();
    expect(session.userId).toBe(user.id);
    expect(session.refreshTokenHash).toBe(
      hashRefreshToken(second.refreshToken),
    );

    // A second session for the same user is independent.
    const otherLogin = await h.authService.login({
      email: user.email,
      password,
    } as any);
    const otherDecoded = h.jwtService.decode(otherLogin.refreshToken) as any;
    expect(otherDecoded.sessionId).not.toBe(firstDecoded.sessionId);
    const rotatedOther = await h.authService.refresh({
      refreshToken: otherLogin.refreshToken,
    } as any);
    expect(
      (h.jwtService.decode(rotatedOther.refreshToken) as any).sessionId,
    ).toBe(otherDecoded.sessionId);
    // First session still intact.
    expect(
      await h.sessions.service.findById(firstDecoded.sessionId),
    ).toBeDefined();
  });

  it('allows exactly one of two simultaneous refreshes', async () => {
    const h = createHarness();
    const { user, password } = await createVerifiedUser(h);
    const first = await h.authService.login({
      email: user.email,
      password,
    } as any);

    const results = await Promise.allSettled([
      h.authService.refresh({ refreshToken: first.refreshToken } as any),
      h.authService.refresh({ refreshToken: first.refreshToken } as any),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      UnauthorizedException,
    );

    const winner = (fulfilled[0] as PromiseFulfilledResult<any>).value;
    const decoded = h.jwtService.decode(winner.refreshToken) as any;
    const session = await h.sessions.service.findById(decoded.sessionId);
    expect(session.refreshTokenHash).toBe(
      hashRefreshToken(winner.refreshToken),
    );
  });

  it('migrates a legacy bcrypt session on refresh', async () => {
    const h = createHarness();
    const { user } = await createVerifiedUser(h);
    const sessionId = randomUUID();
    const legacyToken = await h.jwtService.signAsync(
      { sub: user.id, email: user.email, sessionId },
      { secret: REFRESH_SECRET, expiresIn: '30d' as any },
    );
    const legacyHash = await bcrypt.hash(legacyToken, 10);
    await h.sessions.service.create({
      id: sessionId,
      userId: user.id,
      refreshTokenHash: legacyHash,
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });

    const rotated = await h.authService.refresh({
      refreshToken: legacyToken,
    } as any);
    const decoded = h.jwtService.decode(rotated.refreshToken) as any;
    expect(decoded.sessionId).toBe(sessionId);

    const session = await h.sessions.service.findById(sessionId);
    expect(session.refreshTokenHash).not.toMatch(/^\$2/);
    expect(session.refreshTokenHash).toBe(
      hashRefreshToken(rotated.refreshToken),
    );

    // Old bcrypt token no longer works, but the session survives.
    await expect(
      h.authService.refresh({ refreshToken: legacyToken } as any),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(await h.sessions.service.findById(sessionId)).toBeDefined();
  });
});

describe('history tokens', () => {
  function createGuard(h: ReturnType<typeof createHarness>) {
    return new ProgressSyncAuthGuard(
      h.jwtService,
      h.configService,
      h.users.service,
      h.sessions.service,
    );
  }

  it('history token accepted by progress-sync and rejected by other endpoints', async () => {
    const h = createHarness();
    const { user, password } = await createVerifiedUser(h);
    const login = await h.authService.login({
      email: user.email,
      password,
    } as any);
    const sessionId = (h.jwtService.decode(login.refreshToken) as any)
      .sessionId;

    const { historyToken } = await h.authService.createHistoryToken(
      user.id,
      sessionId,
    );
    const decoded = h.jwtService.decode(historyToken) as any;
    expect(decoded.sub).toBe(user.id);
    expect(decoded.sessionId).toBe(sessionId);
    expect(decoded.purpose).toBe('progress-sync');

    const guard = createGuard(h);
    const { request, context } = guardContext(historyToken);
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user.id).toBe(user.id);

    // All other protected endpoints use JwtStrategy, which must reject it.
    const strategy = new JwtStrategy(h.configService, h.users.service);
    await expect(strategy.validate(decoded)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    // Signature check with the access secret also fails.
    await expect(
      h.jwtService.verifyAsync(historyToken, { secret: ACCESS_SECRET }),
    ).rejects.toBeDefined();
  });

  it('normal access token still accepted by progress-sync', async () => {
    const h = createHarness();
    const { user, password } = await createVerifiedUser(h);
    const login = await h.authService.login({
      email: user.email,
      password,
    } as any);

    const guard = createGuard(h);
    const { request, context } = guardContext(login.accessToken);
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user.id).toBe(user.id);
  });

  it.each([
    [
      'expired',
      async (
        h: ReturnType<typeof createHarness>,
        user: any,
        sessionId: string,
      ) => {
        return h.jwtService.sign(
          {
            sub: user.id,
            sessionId,
            purpose: 'progress-sync',
            exp: Math.floor(Date.now() / 1000) - 10,
          } as any,
          { secret: HISTORY_SECRET },
        );
      },
    ],
    [
      'wrong secret',
      async (
        h: ReturnType<typeof createHarness>,
        user: any,
        sessionId: string,
      ) => {
        return h.jwtService.signAsync(
          { sub: user.id, sessionId, purpose: 'progress-sync' },
          { secret: 'wrong-secret', expiresIn: '30d' as any },
        );
      },
    ],
    [
      'wrong purpose',
      async (
        h: ReturnType<typeof createHarness>,
        user: any,
        sessionId: string,
      ) => {
        return h.jwtService.signAsync(
          { sub: user.id, sessionId, purpose: 'other' },
          { secret: HISTORY_SECRET, expiresIn: '30d' as any },
        );
      },
    ],
    [
      'missing session',
      async (h: ReturnType<typeof createHarness>, user: any) => {
        return h.jwtService.signAsync(
          { sub: user.id, sessionId: randomUUID(), purpose: 'progress-sync' },
          { secret: HISTORY_SECRET, expiresIn: '30d' as any },
        );
      },
    ],
    [
      'expired session',
      async (h: ReturnType<typeof createHarness>, user: any) => {
        const expiredId = randomUUID();
        await h.sessions.service.create({
          id: expiredId,
          userId: user.id,
          refreshTokenHash: hashRefreshToken('x'),
          expiresAt: new Date(Date.now() - 1000),
        });
        return h.jwtService.signAsync(
          { sub: user.id, sessionId: expiredId, purpose: 'progress-sync' },
          { secret: HISTORY_SECRET, expiresIn: '30d' as any },
        );
      },
    ],
    [
      'other user session',
      async (
        h: ReturnType<typeof createHarness>,
        user: any,
        sessionId: string,
      ) => {
        const otherPassword = await bcrypt.hash('password-123', 10);
        const other = await h.users.service.create({
          name: 'Other',
          email: `other-${randomUUID()}@example.com`,
          passwordHash: otherPassword,
          emailVerified: true,
        });
        return h.jwtService.signAsync(
          { sub: other.id, sessionId, purpose: 'progress-sync' },
          { secret: HISTORY_SECRET, expiresIn: '30d' as any },
        );
      },
    ],
  ])('rejects history token with %s', async (_name, makeToken: any) => {
    const h = createHarness();
    const { user, password } = await createVerifiedUser(h);
    const login = await h.authService.login({
      email: user.email,
      password,
    } as any);
    const sessionId = (h.jwtService.decode(login.refreshToken) as any)
      .sessionId;
    const token = await makeToken(h, user, sessionId);

    const guard = createGuard(h);
    const { context } = guardContext(token);
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('history token works after refresh and fails after logout', async () => {
    const h = createHarness();
    const { user, password } = await createVerifiedUser(h);
    const login = await h.authService.login({
      email: user.email,
      password,
    } as any);
    const sessionId = (h.jwtService.decode(login.refreshToken) as any)
      .sessionId;
    const { historyToken } = await h.authService.createHistoryToken(
      user.id,
      sessionId,
    );

    // Refresh keeps the same session, so the history token keeps working.
    await h.authService.refresh({ refreshToken: login.refreshToken } as any);
    const guard = createGuard(h);
    const first = guardContext(historyToken);
    await expect(guard.canActivate(first.context)).resolves.toBe(true);

    // Logout deletes the session, so the history token stops working.
    await h.authService.logout(sessionId);
    const second = guardContext(historyToken);
    await expect(guard.canActivate(second.context)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('access token without sessionId rejected only by history-token endpoint', async () => {
    const h = createHarness();
    const { user } = await createVerifiedUser(h);
    const legacyAccess = await h.jwtService.signAsync(
      { sub: user.id, email: user.email },
      { secret: ACCESS_SECRET, expiresIn: '15m' as any },
    );

    // Normal authentication still accepts it.
    const strategy = new JwtStrategy(h.configService, h.users.service);
    const validated: any = await strategy.validate(
      h.jwtService.decode(legacyAccess) as any,
    );
    expect(validated.id).toBe(user.id);
    expect(validated.sessionId).toBeUndefined();

    const guard = createGuard(h);
    const { context } = guardContext(legacyAccess);
    await expect(guard.canActivate(context)).resolves.toBe(true);

    // History-token endpoint requires a sessionId.
    await expect(
      h.authService.createHistoryToken(user.id, (validated as any).sessionId),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      h.authService.createHistoryToken(user.id, undefined),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('progress-sync guard lookup errors', () => {
  function createGuard(h: ReturnType<typeof createHarness>) {
    return new ProgressSyncAuthGuard(
      h.jwtService,
      h.configService,
      h.users.service,
      h.sessions.service,
    );
  }

  it('propagates user lookup errors for access tokens without trying history', async () => {
    const h = createHarness();
    const { user, password } = await createVerifiedUser(h);
    const login = await h.authService.login({
      email: user.email,
      password,
    } as any);

    const dbError = new Error('user lookup failed');
    h.users.service.findById = jest.fn().mockRejectedValue(dbError);
    const verifySpy = jest.spyOn(h.jwtService, 'verifyAsync');

    const guard = createGuard(h);
    const { context } = guardContext(login.accessToken);
    await expect(guard.canActivate(context)).rejects.toBe(dbError);
    // Only a verification failure tries the other token type.
    expect(verifySpy).toHaveBeenCalledTimes(1);
  });

  it('propagates session lookup errors for history tokens', async () => {
    const h = createHarness();
    const { user, password } = await createVerifiedUser(h);
    const login = await h.authService.login({
      email: user.email,
      password,
    } as any);
    const sessionId = (h.jwtService.decode(login.refreshToken) as any)
      .sessionId;
    const { historyToken } = await h.authService.createHistoryToken(
      user.id,
      sessionId,
    );

    const dbError = new Error('session lookup failed');
    h.sessions.service.findById = jest.fn().mockRejectedValue(dbError);

    const guard = createGuard(h);
    const { context } = guardContext(historyToken);
    await expect(guard.canActivate(context)).rejects.toBe(dbError);
  });

  it('propagates user lookup errors for history tokens', async () => {
    const h = createHarness();
    const { user, password } = await createVerifiedUser(h);
    const login = await h.authService.login({
      email: user.email,
      password,
    } as any);
    const sessionId = (h.jwtService.decode(login.refreshToken) as any)
      .sessionId;
    const { historyToken } = await h.authService.createHistoryToken(
      user.id,
      sessionId,
    );

    const dbError = new Error('user lookup failed');
    h.users.service.findById = jest.fn().mockRejectedValue(dbError);

    const guard = createGuard(h);
    const { context } = guardContext(historyToken);
    await expect(guard.canActivate(context)).rejects.toBe(dbError);
  });

  it('returns 401 when a verified access token has no user', async () => {
    const h = createHarness();
    const token = await h.jwtService.signAsync(
      { sub: randomUUID(), email: 'gone@example.com', sessionId: randomUUID() },
      { secret: ACCESS_SECRET, expiresIn: '15m' as any },
    );
    const verifySpy = jest.spyOn(h.jwtService, 'verifyAsync');

    const guard = createGuard(h);
    const { context } = guardContext(token);
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(verifySpy).toHaveBeenCalledTimes(1);
  });

  it('returns 401 when a history token session has no user', async () => {
    const h = createHarness();
    const { user, password } = await createVerifiedUser(h);
    const login = await h.authService.login({
      email: user.email,
      password,
    } as any);
    const sessionId = (h.jwtService.decode(login.refreshToken) as any)
      .sessionId;
    const { historyToken } = await h.authService.createHistoryToken(
      user.id,
      sessionId,
    );
    h.users.byId.delete(user.id);

    const guard = createGuard(h);
    const { context } = guardContext(historyToken);
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});
