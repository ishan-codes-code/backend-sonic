import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ValidationPipe } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { SignupDto } from './dto/signup.dto';
import {
  ensureSetupToken,
  reloadRuntimeConfig,
} from '../../infrastructure/config/runtime-config';

describe('AuthService signup with setup token', () => {
  let directory: string;
  let previousConfigPath: string | undefined;
  let validToken: string;
  let authUsersService: any;
  let playlistService: any;
  let service: AuthService;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sonic-auth-signup-'));
    previousConfigPath = process.env.CONFIG_PATH;
    process.env.CONFIG_PATH = join(directory, 'config.json');
    reloadRuntimeConfig({ readOnly: true });
    const created = ensureSetupToken();
    validToken = created.token!;

    authUsersService = {
      findByEmail: jest.fn(),
      create: jest.fn(),
      findById: jest.fn(),
      updateFavoritesPlaylistId: jest.fn(),
    };
    playlistService = {
      createFavoritesPlaylist: jest.fn(),
    };
    service = new AuthService(
      authUsersService,
      {} as any,
      {} as any,
      {} as any,
      playlistService,
    );

    authUsersService.findByEmail.mockResolvedValue(null);
    authUsersService.create.mockImplementation(async (user: any) => ({
      id: 'user-1',
      ...user,
    }));
    playlistService.createFavoritesPlaylist.mockResolvedValue({ id: 'fav-1' });
    authUsersService.updateFavoritesPlaylistId.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (previousConfigPath === undefined) delete process.env.CONFIG_PATH;
    else process.env.CONFIG_PATH = previousConfigPath;
    reloadRuntimeConfig({ readOnly: true });
    rmSync(directory, { recursive: true, force: true });
  });

  it('omitted token creates a normal pending user', async () => {
    const result = await service.signup({
      email: 'new@example.com',
      name: 'New',
      password: 'password-123',
    } as any);

    expect(authUsersService.create).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'user', emailVerified: false }),
    );
    expect(result.message).toContain('Waiting for admin approval');
  });

  it('valid token creates an approved admin in the initial insert', async () => {
    const result = await service.signup({
      email: 'admin@example.com',
      name: 'Admin',
      password: 'password-123',
      setupToken: validToken,
    } as any);

    expect(authUsersService.create).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'admin', emailVerified: true }),
    );
    expect(authUsersService.create).toHaveBeenCalledTimes(1);
    expect(result.message).toContain('You can log in');
    expect(JSON.stringify(result)).not.toContain(validToken);
  });

  it('invalid token returns 400 and creates nothing', async () => {
    const error = await service
      .signup({
        email: 'x@example.com',
        name: 'X',
        password: 'password-123',
        setupToken: 'bad-token',
      } as any)
      .then(
        () => null,
        (e) => e,
      );

    expect(error).toMatchObject({ status: 400 });
    expect(String(error.message)).toContain('Invalid setup token');
    expect(authUsersService.create).not.toHaveBeenCalled();
  });

  it('empty token returns 400 and creates nothing', async () => {
    const error = await service
      .signup({
        email: 'x@example.com',
        name: 'X',
        password: 'password-123',
        setupToken: '',
      } as any)
      .then(
        () => null,
        (e) => e,
      );

    expect(error).toMatchObject({ status: 400 });
    expect(authUsersService.create).not.toHaveBeenCalled();
  });

  it('ignores client-supplied role and approval', async () => {
    await service.signup({
      email: 'new@example.com',
      name: 'New',
      password: 'password-123',
      role: 'admin',
      emailVerified: true,
    } as any);

    expect(authUsersService.create).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'user', emailVerified: false }),
    );
  });

  it('existing email is rejected even with a valid token', async () => {
    authUsersService.findByEmail.mockResolvedValue({ id: 'existing' });

    const error = await service
      .signup({
        email: 'taken@example.com',
        name: 'Taken',
        password: 'password-123',
        setupToken: validToken,
      } as any)
      .then(
        () => null,
        (e) => e,
      );

    expect(error).toMatchObject({ status: 400 });
    expect(String(error.message)).toContain('already exists');
    expect(authUsersService.create).not.toHaveBeenCalled();
  });
});

describe('SignupDto validation', () => {
  function pipe() {
    return new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    });
  }

  it('rejects client-supplied role', async () => {
    await expect(
      pipe().transform(
        {
          email: 'new@example.com',
          name: 'New',
          password: 'password-123',
          role: 'admin',
        },
        { type: 'body', metatype: SignupDto } as any,
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('rejects client-supplied approval', async () => {
    await expect(
      pipe().transform(
        {
          email: 'new@example.com',
          name: 'New',
          password: 'password-123',
          emailVerified: true,
        },
        { type: 'body', metatype: SignupDto } as any,
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('accepts an omitted setupToken', async () => {
    const result = (await pipe().transform(
      { email: 'new@example.com', name: 'New', password: 'password-123' },
      { type: 'body', metatype: SignupDto } as any,
    )) as SignupDto;
    expect(result.setupToken).toBeUndefined();
  });
});

describe('AuthService login check order', () => {
  let authUsersService: any;
  let service: AuthService;

  beforeEach(() => {
    authUsersService = {
      findByEmail: jest.fn(),
      create: jest.fn(),
      findById: jest.fn(),
    };
    service = new AuthService(
      authUsersService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  async function pendingUser(overrides: any = {}) {
    const passwordHash = await bcrypt.hash('correct-password-123', 4);
    return {
      id: 'user-1',
      email: 'pending@example.com',
      passwordHash,
      emailVerified: false,
      ...overrides,
    };
  }

  it('wrong password on a pending account does not reveal approval state', async () => {
    authUsersService.findByEmail.mockResolvedValue(await pendingUser());

    const error = await service
      .login({ email: 'pending@example.com', password: 'wrong-password-123' })
      .then(
        () => null,
        (e) => e,
      );

    expect(error).toMatchObject({
      status: 401,
      message: 'Invalid credentials',
    });
  });

  it('correct password on a pending account reports waiting for approval', async () => {
    authUsersService.findByEmail.mockResolvedValue(await pendingUser());

    const error = await service
      .login({ email: 'pending@example.com', password: 'correct-password-123' })
      .then(
        () => null,
        (e) => e,
      );

    expect(error).toMatchObject({ status: 401 });
    expect(String(error.message)).toBe(
      'Waiting for admin approval. Ask your server admin.',
    );
  });

  it('null approval counts as pending', async () => {
    authUsersService.findByEmail.mockResolvedValue(
      await pendingUser({ emailVerified: null }),
    );

    const error = await service
      .login({ email: 'pending@example.com', password: 'correct-password-123' })
      .then(
        () => null,
        (e) => e,
      );

    expect(String(error.message)).toBe(
      'Waiting for admin approval. Ask your server admin.',
    );
  });
});
