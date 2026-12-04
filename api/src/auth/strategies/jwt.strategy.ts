import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import configuration from '../../config/configuration';
import { AccessTokenPayload, AuthenticatedUser } from '../../common/types/authenticated-user';
import { ErrorCode } from '../../common/types/error-response';
import { AuthService } from '../auth.service';

/**
 * Verifies dashboard access tokens.
 *
 * Two checks run on every request:
 *   1. The signature and expiry, handled by passport-jwt.
 *   2. The database session referenced by the `jti` claim, plus the user's
 *      current role and disabled flag.
 *
 * The second check is what makes revocation immediate. It costs one indexed
 * lookup per request, which is negligible compared with the database work each
 * endpoint performs anyway.
 */
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    @Inject(configuration.KEY)
    config: ConfigType<typeof configuration>,
    private readonly authService: AuthService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.jwt.secret,
    });
  }

  /**
   * Converts the verified payload into the request user.
   *
   * Throwing here produces a 401 through `JwtAuthGuard`, so a token whose
   * session was revoked behaves exactly like an invalid token.
   */
  async validate(payload: AccessTokenPayload): Promise<AuthenticatedUser> {
    const { sub, jti, email } = payload;

    if (!sub || !jti) {
      throw this.unauthorized();
    }

    const session = await this.authService.findActiveSession(jti, sub);
    if (!session) {
      throw this.unauthorized();
    }

    // Read the role from the database rather than trusting the token so a role
    // change or an account disable applies on the very next request.
    const role = await this.authService.findActiveUserRole(sub);
    if (!role) {
      throw this.unauthorized();
    }

    return {
      id: sub,
      email,
      displayName: '',
      role,
      // The session row id, so logout can revoke exactly this session.
      sessionId: session.sessionId,
    };
  }

  private unauthorized(): UnauthorizedException {
    return new UnauthorizedException({
      statusCode: 401,
      code: ErrorCode.Unauthenticated,
      message: 'Your session is no longer valid. Please sign in again.',
    });
  }
}
