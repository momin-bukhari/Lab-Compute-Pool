import { Inject, Injectable } from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UserRole } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import configuration from '../config/configuration';
import { PrismaService } from '../database/prisma.service';
import { PasswordService } from './password.service';
import { LoginResponse, PublicUser, toPublicUser } from './types/auth.types';
import { InvalidCredentialsException } from './exceptions/auth.exceptions';
import { AccessTokenPayload } from '../common/types/authenticated-user';

/**
 * Owns dashboard authentication: credential checking, session creation and
 * session revocation.
 *
 * Design notes:
 *
 * - Sessions live in PostgreSQL and the token's `jti` points at that row. A
 *   valid signature is therefore necessary but not sufficient: the row must
 *   also exist, be unexpired and be unrevoked. That is what makes logout and
 *   administrative revocation take effect immediately rather than after the
 *   access token expires.
 *
 * - A failed login always produces the same error, whether the email is unknown,
 *   the password is wrong, or the password hash is corrupt. Distinguishing them
 *   would turn the endpoint into an account-enumeration oracle.
 *
 * - A disabled account is rejected with a generic message too. The distinction
 *   between "wrong password" and "account disabled" is only revealed to someone
 *   who already proved they know the password, which keeps the same
 *   enumeration property.
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwordService: PasswordService,
    private readonly jwtService: JwtService,
    @Inject(configuration.KEY)
    private readonly config: ConfigType<typeof configuration>,
  ) {}

  /**
   * Verifies credentials and issues a new session.
   *
   * @param email    raw email from the request; normalised here
   * @param password plaintext password from the request
   */
  async login(email: string, password: string): Promise<LoginResponse> {
    const normalisedEmail = normaliseEmail(email);

    const user = await this.prisma.user.findUnique({
      where: { email: normalisedEmail },
      select: {
        id: true,
        email: true,
        displayName: true,
        role: true,
        passwordHash: true,
        disabledAt: true,
      },
    });

    // Hash a dummy value even when the user does not exist. Without this, an
    // unknown email would answer noticeably faster than a known one and the
    // timing difference would reveal which accounts exist.
    if (!user) {
      await this.passwordService.verifyPassword(
        password,
        '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHR2YWx1ZQ$0000000000000000000000000000000000000000000',
      );
      throw new InvalidCredentialsException();
    }

    const passwordMatches = await this.passwordService.verifyPassword(password, user.passwordHash);
    if (!passwordMatches) {
      throw new InvalidCredentialsException();
    }

    if (user.disabledAt !== null) {
      throw new InvalidCredentialsException();
    }

    const sessionId = randomUUID();
    const jti = randomUUID();
    const expiresInSeconds = this.config.jwt.expiresInSeconds;
    const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);

    // Create the session before signing the token. If the insert fails the
    // client receives an error and no usable token exists, which is preferable
    // to handing out a token whose session row was never written.
    await this.prisma.session.create({
      data: {
        id: sessionId,
        userId: user.id,
        tokenJti: jti,
        expiresAt,
      },
    });

    const payload: AccessTokenPayload = {
      sub: user.id,
      jti,
      email: user.email,
      role: user.role,
    };

    const accessToken = await this.jwtService.signAsync(payload, {
      expiresIn: expiresInSeconds,
    });

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: expiresInSeconds,
      user: toPublicUser(user),
    };
  }

  /**
   * Returns the current user's public profile.
   *
   * Re-reads the user so a role change or a disable performed after the token
   * was issued is reflected immediately.
   */
  async getCurrentUser(userId: string): Promise<PublicUser> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { id: true, email: true, displayName: true, role: true },
    });
    return toPublicUser(user);
  }

  /**
   * Revokes the session behind the presented token.
   *
   * Marking the row revoked is enough: the JWT strategy rejects a token whose
   * session is revoked, so the token stops working on the next request. This is
   * why no token blocklist is needed.
   */
  async logout(sessionId: string): Promise<void> {
    // `updateMany` with a null guard keeps this idempotent: logging out twice,
    // or after the session expired, is not an error for the client.
    await this.prisma.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  /**
   * Validates a session referenced by a token's `jti` claim.
   *
   * Called by the JWT strategy on every authenticated request. Returns null when
   * the session is missing, revoked or expired, which the strategy turns into a
   * 401.
   *
   * The lookup is by `token_jti`, not by the session's primary key: the token
   * carries the JWT identifier, and `token_jti` is the unique index that maps it
   * back to the row. The row's own id is returned so logout can revoke the exact
   * session without a second query.
   */
  async findActiveSession(tokenJti: string, userId: string): Promise<{ sessionId: string } | null> {
    const session = await this.prisma.session.findUnique({
      where: { tokenJti },
      select: { id: true, userId: true, revokedAt: true, expiresAt: true },
    });

    if (!session) {
      return null;
    }
    if (session.userId !== userId) {
      return null;
    }
    if (session.revokedAt !== null) {
      return null;
    }
    if (session.expiresAt.getTime() <= Date.now()) {
      return null;
    }

    return { sessionId: session.id };
  }

  /**
   * Looks up the role of a user for token verification.
   *
   * Reading the role fresh on each request means a demoted administrator loses
   * their privileges immediately instead of when the token expires.
   */
  async findActiveUserRole(userId: string): Promise<UserRole | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, disabledAt: true },
    });

    if (!user || user.disabledAt !== null) {
      return null;
    }
    return user.role;
  }
}

/**
 * Canonical form of an email address for storage and lookup.
 *
 * Only trimming and lowercasing are applied. Full RFC normalisation (removing
 * dots, stripping sub-addressing) would be wrong for a university domain where
 * those forms can be distinct addresses.
 */
export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}
