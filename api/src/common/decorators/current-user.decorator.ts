import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { Request } from 'express';
import { AuthenticatedUser } from '../types/authenticated-user';

/**
 * Injects the authenticated dashboard user into a controller handler.
 *
 * `@CurrentUser()` returns the whole user; `@CurrentUser('id')` returns one
 * property. The decorator reads what `JwtAuthGuard` placed on the request, so it
 * must only be used on routes protected by that guard.
 */
export const CurrentUser = createParamDecorator(
  (property: keyof AuthenticatedUser | undefined, context: ExecutionContext) => {
    const request = context.switchToHttp().getRequest<Request>();
    // Express types `user` as its own generic `User`; the project's shape is
    // attached by `JwtStrategy`, so the read is narrowed here.
    const user = request.user as AuthenticatedUser | undefined;
    if (!user) {
      return undefined;
    }
    return property ? user[property] : user;
  },
);
