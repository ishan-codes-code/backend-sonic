import { ExecutionContext } from '@nestjs/common';
import { AdminGuard } from './admin.guard';

function mockContext(user: unknown): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
}

describe('AdminGuard', () => {
  const guard = new AdminGuard();

  it('rejects requests without a login with 401', () => {
    expect(() => guard.canActivate(mockContext(undefined))).toThrow(
      expect.objectContaining({ status: 401 }),
    );
  });

  it('rejects non-admin users with 403', () => {
    for (const user of [{ role: 'user' }, { role: 'superuser' }, {}]) {
      expect(() => guard.canActivate(mockContext(user))).toThrow(
        expect.objectContaining({ status: 403 }),
      );
    }
  });

  it('allows admins', () => {
    expect(guard.canActivate(mockContext({ role: 'admin' }))).toBe(true);
  });
});
