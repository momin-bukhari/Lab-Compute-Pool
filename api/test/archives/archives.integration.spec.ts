import { INestApplication } from '@nestjs/common';
import { PrismaService } from '../../src/database/prisma.service';
import { assertTestDatabase, createHarness, hasTestDatabase, Harness, resetDatabase } from '../integration/test-harness';
import { request } from '../integration/fixtures';

const describeWithDatabase = hasTestDatabase() ? describe : describe.skip;

describeWithDatabase('archive upload authentication (requires PostgreSQL)', () => {
  let harness: Harness;
  let app: INestApplication;

  beforeAll(async () => {
    assertTestDatabase();
    harness = await createHarness();
    app = harness.app;
  });

  afterAll(async () => app?.close());

  beforeEach(async () => resetDatabase(harness.prisma as PrismaService));

  it('returns 401 without a JWT', async () => {
    const response = await request(app.getHttpServer()).post('/jobs/archives').attach('archive', Buffer.from('not a zip'), 'archive.zip');
    expect(response.status).toBe(401);
  });
});
