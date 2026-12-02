import { AdminUsersController } from './admin-users.controller';
import { AdminUsersService } from './admin-users.service';
import { ApiModule } from './api.module';
import { SetupModule } from './setup.module';
import { WorkerModule } from '../worker/worker.module';
import { AdminGuard } from '../../infrastructure/common/guards/admin.guard';
import { JwtAuthGuard } from '../../infrastructure/common/guards/jwt-auth.guard';

// youtubei.js ships ESM only, which jest cannot load; stub it out so the
// transitively imported recommendation module can be instantiated.
jest.mock('youtubei.js', () => ({
  Innertube: { create: jest.fn() },
}));

function dbMock() {
  const findMany = jest.fn();
  const findFirst = jest.fn();
  const updateReturning = jest.fn();
  const updateWhere = jest.fn().mockReturnValue({ returning: updateReturning });
  const updateSet = jest.fn().mockReturnValue({ where: updateWhere });
  const update = jest.fn().mockReturnValue({ set: updateSet });
  const deleteReturning = jest.fn();
  const deleteWhere = jest.fn().mockReturnValue({ returning: deleteReturning });
  const del = jest.fn().mockReturnValue({ where: deleteWhere });
  const db: any = {
    query: { users: { findMany, findFirst } },
    update,
    delete: del,
    _mocks: {
      findMany,
      findFirst,
      update,
      updateSet,
      updateWhere,
      updateReturning,
      delete: del,
      deleteWhere,
      deleteReturning,
    },
  };
  return db;
}

function makeService(db: any) {
  return new AdminUsersService(db);
}

describe('AdminUsersController route wiring', () => {
  it('routes under admin with JwtAuthGuard then AdminGuard', () => {
    const guards = Reflect.getMetadata(
      '__guards__',
      AdminUsersController,
    ) as unknown[];
    expect(guards).toEqual([JwtAuthGuard, AdminGuard]);
    expect(Reflect.getMetadata('path', AdminUsersController)).toBe('admin');
  });

  it('is registered in ApiModule only, not SetupModule or the worker', () => {
    const apiControllers = Reflect.getMetadata(
      'controllers',
      ApiModule,
    ) as unknown[];
    const setupControllers = Reflect.getMetadata(
      'controllers',
      SetupModule,
    ) as unknown[];
    const workerControllers = Reflect.getMetadata(
      'controllers',
      WorkerModule,
    ) as unknown[];
    expect(apiControllers).toContain(AdminUsersController);
    expect(setupControllers).not.toContain(AdminUsersController);
    expect(workerControllers).not.toContain(AdminUsersController);
  });

  it('registers the service in ApiModule', () => {
    const apiProviders = Reflect.getMetadata(
      'providers',
      ApiModule,
    ) as unknown[];
    expect(apiProviders).toContain(AdminUsersService);
  });
});

describe('AdminUsersService listUsers', () => {
  it('returns only safe fields with approved from emailVerified', async () => {
    const db = dbMock();
    const createdAt = new Date('2024-01-01T00:00:00.000Z');
    db._mocks.findMany.mockResolvedValue([
      {
        id: 'u1',
        name: 'Approved',
        email: 'a@example.com',
        role: 'admin',
        emailVerified: true,
        createdAt,
        passwordHash: 'hash-1',
        favoritesPlaylistId: 'fav-1',
      },
      {
        id: 'u2',
        name: 'Pending',
        email: 'p@example.com',
        role: 'user',
        emailVerified: false,
        createdAt,
        passwordHash: 'hash-2',
        favoritesPlaylistId: 'fav-2',
      },
      {
        id: 'u3',
        name: 'Null',
        email: 'n@example.com',
        role: 'user',
        emailVerified: null,
        createdAt,
        passwordHash: 'hash-3',
        favoritesPlaylistId: null,
      },
    ]);

    const result = await makeService(db).listUsers();

    expect(result).toEqual([
      {
        id: 'u1',
        name: 'Approved',
        email: 'a@example.com',
        role: 'admin',
        approved: true,
        createdAt,
      },
      {
        id: 'u2',
        name: 'Pending',
        email: 'p@example.com',
        role: 'user',
        approved: false,
        createdAt,
      },
      {
        id: 'u3',
        name: 'Null',
        email: 'n@example.com',
        role: 'user',
        approved: false,
        createdAt,
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('hash-');
    expect(JSON.stringify(result)).not.toContain('fav-');
  });
});

describe('AdminUsersService approve/reject', () => {
  it('approves a pending user', async () => {
    const db = dbMock();
    db._mocks.findFirst.mockResolvedValue({
      id: 'u1',
      role: 'user',
      emailVerified: false,
    });
    db._mocks.updateReturning.mockResolvedValue([{ id: 'u1' }]);

    const result = await makeService(db).approveUser('u1');

    expect(result).toEqual({ id: 'u1', approved: true });
    expect(db._mocks.updateSet).toHaveBeenCalledWith({ emailVerified: true });
  });

  it('rejects approving an already approved user', async () => {
    const db = dbMock();
    db._mocks.findFirst.mockResolvedValue({
      id: 'u1',
      role: 'user',
      emailVerified: true,
    });

    await expect(makeService(db).approveUser('u1')).rejects.toMatchObject({
      status: 400,
    });
    expect(db._mocks.update).not.toHaveBeenCalled();
  });

  it('returns 404 when approving a missing user', async () => {
    const db = dbMock();
    db._mocks.findFirst.mockResolvedValue(null);

    await expect(makeService(db).approveUser('missing')).rejects.toMatchObject({
      status: 404,
    });
  });

  it('rejects a pending user with a conditional delete', async () => {
    const db = dbMock();
    db._mocks.deleteReturning.mockResolvedValue([{ id: 'u1' }]);

    const result = await makeService(db).rejectUser('u1');

    expect(result).toEqual({ id: 'u1', rejected: true });
    expect(db._mocks.delete).toHaveBeenCalled();
    expect(db._mocks.deleteWhere).toHaveBeenCalled();
    // The delete itself decides; no lookup is needed on success.
    expect(db._mocks.findFirst).not.toHaveBeenCalled();
  });

  it('never rejects an approved user, even if approval lands first', async () => {
    const db = dbMock();
    // Conditional delete matched nothing because the row is now approved.
    db._mocks.deleteReturning.mockResolvedValue([]);
    db._mocks.findFirst.mockResolvedValue({
      id: 'u1',
      role: 'user',
      emailVerified: true,
    });

    await expect(makeService(db).rejectUser('u1')).rejects.toMatchObject({
      status: 400,
    });
    expect(db._mocks.delete).toHaveBeenCalled();
  });

  it('never rejects an admin', async () => {
    const db = dbMock();
    db._mocks.deleteReturning.mockResolvedValue([]);
    db._mocks.findFirst.mockResolvedValue({
      id: 'u1',
      role: 'admin',
      emailVerified: true,
    });

    await expect(makeService(db).rejectUser('u1')).rejects.toMatchObject({
      status: 400,
    });
  });

  it('returns 404 when rejecting a missing user', async () => {
    const db = dbMock();
    db._mocks.deleteReturning.mockResolvedValue([]);
    db._mocks.findFirst.mockResolvedValue(null);

    await expect(makeService(db).rejectUser('missing')).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe('AdminUsersService promote/demote', () => {
  it('promotes an approved user only', async () => {
    const db = dbMock();
    db._mocks.findFirst.mockResolvedValue({
      id: 'u1',
      role: 'user',
      emailVerified: true,
    });
    db._mocks.updateReturning.mockResolvedValue([{ id: 'u1' }]);

    const result = await makeService(db).makeAdmin('u1');

    expect(result).toEqual({ id: 'u1', role: 'admin' });
    expect(db._mocks.updateSet).toHaveBeenCalledWith({ role: 'admin' });
  });

  it('refuses to promote pending and null-approval users', async () => {
    for (const emailVerified of [false, null]) {
      const db = dbMock();
      db._mocks.findFirst.mockResolvedValue({
        id: 'u1',
        role: 'user',
        emailVerified,
      });

      await expect(makeService(db).makeAdmin('u1')).rejects.toMatchObject({
        status: 400,
      });
      expect(db._mocks.update).not.toHaveBeenCalled();
    }
  });

  it('refuses to promote an existing admin', async () => {
    const db = dbMock();
    db._mocks.findFirst.mockResolvedValue({
      id: 'u1',
      role: 'admin',
      emailVerified: true,
    });

    await expect(makeService(db).makeAdmin('u1')).rejects.toMatchObject({
      status: 400,
    });
  });

  it('demotes another admin and keeps approval untouched', async () => {
    const db = dbMock();
    db._mocks.findFirst.mockResolvedValue({
      id: 'target',
      role: 'admin',
      emailVerified: true,
    });
    db._mocks.updateReturning.mockResolvedValue([{ id: 'target' }]);

    const result = await makeService(db).removeAdmin('target', 'me');

    expect(result).toEqual({ id: 'target', role: 'user' });
    expect(db._mocks.updateSet).toHaveBeenCalledWith({ role: 'user' });
  });

  it('blocks self-demotion without touching the database row', async () => {
    const db = dbMock();

    await expect(makeService(db).removeAdmin('me', 'me')).rejects.toMatchObject(
      { status: 400 },
    );
    expect(db._mocks.findFirst).not.toHaveBeenCalled();
    expect(db._mocks.update).not.toHaveBeenCalled();
  });

  it('refuses to demote a non-admin', async () => {
    const db = dbMock();
    db._mocks.findFirst.mockResolvedValue({
      id: 'u1',
      role: 'user',
      emailVerified: true,
    });

    await expect(makeService(db).removeAdmin('u1', 'me')).rejects.toMatchObject(
      { status: 400 },
    );
  });
});
