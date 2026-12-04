-- Correction set for the backend review.
--
-- Three changes, all schema-level:
--
--   1. Add BUSY to the worker runtime status enum. A machine that reports itself
--      occupied without holding one of our leases is not IDLE and must not be
--      offered work, and it is not RUNNING either because that state is owned by
--      the claim transaction.
--
--   2. Enforce CPU requests in exact 0.5 vCPU increments. The existing range
--      check (0.5 to 4) allowed values such as 0.7, which the worker would pass
--      to Docker as `--cpus 0.7`. The rule belongs in the database as well as the
--      DTO, so a path that bypasses validation still cannot store it.
--
--   3. Turn images.added_by into a real foreign key to users. It was a loose UUID
--      column, so a bogus value would be accepted and the admin listing could not
--      join to the operator. ON DELETE SET NULL keeps the allow-list entry when an
--      account is removed: the image policy does not stop applying because its
--      author left.

-- ---------------------------------------------------------------------------
-- 1. Worker runtime status: BUSY
-- ---------------------------------------------------------------------------
-- PostgreSQL cannot remove an enum value in place, but adding one is a plain
-- ALTER on the type and is safe for existing rows.
ALTER TYPE "WorkerRuntimeStatus" ADD VALUE IF NOT EXISTS 'BUSY';

-- ---------------------------------------------------------------------------
-- 2. CPU must be a multiple of 0.5
-- ---------------------------------------------------------------------------
-- The column is DECIMAL(4,2), so arithmetic on it is exact and the modulo test is
-- reliable. The existing range check stays; this adds the granularity rule.
ALTER TABLE "jobs"
  ADD CONSTRAINT "jobs_cpu_half_increment_check"
  CHECK (mod("cpu" * 2, 1) = 0);

-- ---------------------------------------------------------------------------
-- 3. images.added_by becomes a foreign key
-- ---------------------------------------------------------------------------
-- Existing rows are either null (seeded before an administrator existed) or an
-- administrator id written by the API. A null is allowed; a value that does not
-- reference a user would have been a bug, and there are none, but the constraint
-- is added defensively after clearing any orphan so the migration cannot fail on
-- a database that was edited by hand.
UPDATE "images" i
   SET "added_by" = NULL
 WHERE "added_by" IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM "users" u WHERE u."id" = i."added_by");

ALTER TABLE "images"
  ADD CONSTRAINT "images_added_by_fkey"
  FOREIGN KEY ("added_by") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX IF NOT EXISTS "images_added_by_idx" ON "images"("added_by");
