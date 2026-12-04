import { SetMetadata } from '@nestjs/common';
import { UserRole } from '@prisma/client';

export const ROLES_METADATA_KEY = 'authorized_roles';

/**
 * Declares which roles may call a handler or an entire controller.
 *
 * Used together with `RolesGuard`. Declaring the required roles next to the
 * route keeps the authorisation rule visible where it applies, instead of
 * hiding it in a central table that is easy to forget to update.
 */
export const Roles = (...roles: UserRole[]): MethodDecorator & ClassDecorator =>
  SetMetadata(ROLES_METADATA_KEY, roles);
