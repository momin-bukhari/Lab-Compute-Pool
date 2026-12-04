import { Injectable, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

/**
 * Marks a route as requiring a valid dashboard access token.
 *
 * Delegates to the `jwt` Passport strategy, which verifies the signature,
 * expiry and the backing database session. The custom `handleRequest` exists so
 * every authentication failure returns the documented 401 envelope and code
 * rather than Passport's default body.
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  override handleRequest<TUser>(error: unknown, user: TUser | false): TUser {
    if (error || !user) {
      throw new UnauthorizedException({
        statusCode: 401,
        code: 'UNAUTHENTICATED',
        message: 'Authentication is required to access this resource',
      });
    }
    return user;
  }
}
