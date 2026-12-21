import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';

/**
 * Allows only admin users. Runs after JwtAuthGuard, using the user already
 * loaded from the DB by the JWT strategy (request.user). Anything other than
 * role "admin" gets 403; a missing user (no login) gets 401.
 */
@Injectable()
export class AdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<{ user?: { role?: unknown } }>();
    const user = request?.user;
    if (!user) {
      throw new UnauthorizedException('Authentication is required.');
    }
    if (user.role !== 'admin') {
      throw new ForbiddenException('Admin access is required.');
    }
    return true;
  }
}
