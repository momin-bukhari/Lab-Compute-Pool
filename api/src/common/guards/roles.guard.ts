import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '@prisma/client';
import { Request } from 'express';
import { ROLES_METADATA_KEY } from '../decorators/roles.decorator';
import { ErrorCode } from '../types/error-response';
import { AuthenticatedUser } from '../types/authenticated-user';

/**
 * Enforces the roles declared with `@Roles(...)`.
 *
 * Runs after `JwtAuthGuard`, so at this point the request user is guaranteed to
 * exist. A route with no `@Roles` metadata is allowed through: that is the
 * common case for "any authenticated student" endpoints.
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRoles = this.reflector.getAllAndOverride<UserRole[] | undefined>(
      ROLES_METADATA_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (!requiredRoles || requiredRoles.length === 0) {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();
    // Narrowed explicitly: Express declares `user` as a generic type, so the
    // project's `AuthenticatedUser` shape has to be asserted here.
    const user = request.user as AuthenticatedUser | undefined;

    if (!user) {
      // Defensive: this should be unreachable when the guard order is correct.
      throw new ForbiddenException({
        statusCode: 403,
        code: ErrorCode.Forbidden,
        message: 'Authentication is required to access this resource',
      });
    }

    if (!requiredRoles.includes(user.role)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: ErrorCode.Forbidden,
        message: 'This operation requires administrator privileges',
      });
    }

    return true;
  }
}
