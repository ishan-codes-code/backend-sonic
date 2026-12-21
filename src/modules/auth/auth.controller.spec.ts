import { AuthController } from './auth.controller';

describe('AuthController getMe', () => {
  const controller = new AuthController({} as any, {} as any);

  it('returns the role and never the password hash', () => {
    const result = controller.getMe({
      id: 'user-1',
      name: 'Ada',
      email: 'ada@example.com',
      role: 'admin',
      createdAt: new Date('2024-01-01T00:00:00.000Z'),
      favoritesPlaylistId: 'fav-1',
      passwordHash: 'super-secret-hash',
    } as any);

    expect(result.user.role).toBe('admin');
    expect(result.user).not.toHaveProperty('passwordHash');
    expect(JSON.stringify(result)).not.toContain('super-secret-hash');
  });

  it('returns the user role for regular users', () => {
    const result = controller.getMe({
      id: 'user-2',
      name: 'Bob',
      email: 'bob@example.com',
      role: 'user',
      createdAt: new Date('2024-01-01T00:00:00.000Z'),
      favoritesPlaylistId: 'fav-2',
    } as any);

    expect(result.user.role).toBe('user');
  });
});
