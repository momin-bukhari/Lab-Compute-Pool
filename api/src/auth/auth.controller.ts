import { Body, Controller, Get, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../common/types/authenticated-user';
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { LoginResponse, PublicUser } from './types/auth.types';

/**
 * Dashboard authentication endpoints.
 *
 * Route summary:
 *   POST /auth/login   - exchange credentials for an access token (rate limited)
 *   GET  /auth/me      - profile of the authenticated user
 *   POST /auth/logout  - revoke the session behind the presented token
 */
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  /**
   * Authenticates a student or administrator.
   *
   * Rate limited to ten attempts per minute per client address. The limit is
   * deliberately well above a human's typing speed but far below what a password
   * spraying attempt needs, and it is applied per route so it does not affect
   * the worker endpoints.
   */
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async login(@Body() dto: LoginDto): Promise<LoginResponse> {
    return this.authService.login(dto.email, dto.password);
  }

  /**
   * Returns the profile of the caller.
   *
   * Requires a valid, unrevoked session. The response shape matches the `user`
   * object in the login response so a dashboard can use one type for both.
   */
  @Get('me')
  @UseGuards(JwtAuthGuard)
  async me(@CurrentUser() user: AuthenticatedUser): Promise<PublicUser> {
    return this.authService.getCurrentUser(user.id);
  }

  /**
   * Revokes the current session.
   *
   * Answers 204 whether or not the session was already revoked, so a client can
   * always treat logout as successful and discard its token.
   */
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(JwtAuthGuard)
  async logout(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    await this.authService.logout(user.sessionId);
  }
}
