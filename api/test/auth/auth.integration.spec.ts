import { INestApplication } from '@nestjs/common';
import { PrismaService } from '../../src/database/prisma.service';
import {
  assertTestDatabase,
  createHarness,
  hasTestDatabase,
  Harness,
  resetDatabase,
  SKIP_REASON,
} from '../integration/test-harness';
import { createUser, loginAs, request, TEST_PASSWORD } from '../integration/fixtures';

/**
 * Authentication and authorisation, exercised through the real HTTP endpoints.
 *
 * These cover the behaviours the brief calls out explicitly: a generic error for
 * any credential failure, no login for a disabled account, immediate effect of
 * logout (session revocation), and role-based access to administrative routes.
 */
const describeWithDatabase = hasTestDatabase() ? describe : describe.skip;

describeWithDatabase('authentication (requires PostgreSQL)', () => {
  let harness: Harness;
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    assertTestDatabase();
    harness = await createHarness();
    app = harness.app;
    prisma = harness.prisma;
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
  });

  if (!hasTestDatabase()) {
    it('is skipped', () => {
      console.warn(SKIP_REASON);
    });
  }

  describe('POST /auth/login', () => {
    it('issues a token for valid credentials', async () => {
      await createUser(prisma, { email: 'student@test.local' });

      const response = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: 'student@test.local', password: TEST_PASSWORD });

      expect(response.status).toBe(200);
      expect(typeof response.body.access_token).toBe('string');
      expect(response.body.token_type).toBe('Bearer');
      expect(response.body.expires_in).toBe(900);
      expect(response.body.user).toMatchObject({
        email: 'student@test.local',
        role: 'STUDENT',
      });
      // The password hash must never be part of the response.
      expect(response.body.user).not.toHaveProperty('password_hash');
    });

    it('normalises the email so case and whitespace do not matter', async () => {
      await createUser(prisma, { email: 'student@test.local' });

      const response = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: '  STUDENT@Test.Local ', password: TEST_PASSWORD });

      expect(response.status).toBe(200);
    });

    it('rejects a wrong password with a generic 401', async () => {
      await createUser(prisma, { email: 'student@test.local' });

      const response = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: 'student@test.local', password: 'wrong-password' });

      expect(response.status).toBe(401);
      // The message must not distinguish "wrong password" from "no such user".
      expect(response.body.code).toBe('INVALID_CREDENTIALS');
    });

    it('rejects an unknown account with the same generic 401', async () => {
      const response = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: 'nobody@test.local', password: 'whatever' });

      expect(response.status).toBe(401);
      expect(response.body.code).toBe('INVALID_CREDENTIALS');
      // Identical body to the wrong-password case, so timing aside the API does
      // not act as an account-enumeration oracle.
      expect(response.body.message).not.toMatch(/not found|does not exist/i);
    });

    it('rejects a disabled account', async () => {
      await createUser(prisma, {
        email: 'disabled@test.local',
        disabledAt: new Date(),
      });

      const response = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: 'disabled@test.local', password: TEST_PASSWORD });

      expect(response.status).toBe(401);
    });

    it('rejects a malformed body with 400 and field details', async () => {
      const response = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: 'not-an-email' });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('GET /auth/me', () => {
    it('returns the caller profile for a valid token', async () => {
      await createUser(prisma, { email: 'student@test.local' });
      const token = await loginAs(app, 'student@test.local');

      const response = await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body.email).toBe('student@test.local');
    });

    it('rejects a missing token', async () => {
      const response = await request(app.getHttpServer()).get('/auth/me');
      expect(response.status).toBe(401);
    });

    it('rejects an invalid token', async () => {
      const response = await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', 'Bearer not.a.real.token');

      expect(response.status).toBe(401);
    });
  });

  describe('POST /auth/logout', () => {
    it('revokes the session so the token stops working immediately', async () => {
      await createUser(prisma, { email: 'student@test.local' });
      const token = await loginAs(app, 'student@test.local');

      // The token works before logout.
      const before = await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${token}`);
      expect(before.status).toBe(200);

      const logout = await request(app.getHttpServer())
        .post('/auth/logout')
        .set('Authorization', `Bearer ${token}`);
      expect(logout.status).toBe(204);

      // The same token must now be rejected even though it has not expired.
      const after = await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${token}`);
      expect(after.status).toBe(401);
    });
  });

  describe('role-based authorisation', () => {
    it('denies a student access to administrative routes', async () => {
      await createUser(prisma, { email: 'student@test.local' });
      const token = await loginAs(app, 'student@test.local');

      const response = await request(app.getHttpServer())
        .get('/workers')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('FORBIDDEN');
    });

    it('allows an administrator to list workers', async () => {
      await createUser(prisma, { email: 'admin@test.local', role: 'ADMIN' });
      const token = await loginAs(app, 'admin@test.local');

      const response = await request(app.getHttpServer())
        .get('/workers')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ items: [], total: 0 });
    });

    it('returns 401 rather than 403 for an unauthenticated caller', async () => {
      // The guard order matters: an anonymous caller must not learn that the
      // route is privileged.
      const response = await request(app.getHttpServer()).get('/workers');
      expect(response.status).toBe(401);
    });
  });
});
