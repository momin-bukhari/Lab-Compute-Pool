-- Integrity constraints that Prisma's schema language cannot express.
--
-- Prisma models primary keys, foreign keys, uniqueness and plain indexes. The
-- rules below are enforced by PostgreSQL instead, so an invalid row cannot be
-- written even by a buggy application path, a migration script or a manual
-- psql session. Application-level validation still exists and produces the
-- friendly error messages; this migration is the last line of defence.

-- ---------------------------------------------------------------------------
-- Job resource limits
--
-- The documented limits (implementation plan section 3.2) are CPU 0.5 to 4
-- vCPU, memory 1 MB to 8192 MB, timeout 60 to 86400 seconds and at most 3
-- attempts. They are duplicated here on purpose: the API owns the readable
-- validation message, the database owns the invariant.
-- ---------------------------------------------------------------------------
ALTER TABLE "jobs"
  ADD CONSTRAINT "jobs_cpu_range_check" CHECK ("cpu" >= 0.5 AND "cpu" <= 4),
  ADD CONSTRAINT "jobs_memory_mb_range_check" CHECK ("memory_mb" >= 1 AND "memory_mb" <= 8192),
  ADD CONSTRAINT "jobs_timeout_s_range_check" CHECK ("timeout_s" >= 60 AND "timeout_s" <= 86400),
  ADD CONSTRAINT "jobs_max_attempts_range_check" CHECK ("max_attempts" >= 1 AND "max_attempts" <= 3),
  ADD CONSTRAINT "jobs_attempt_count_non_negative_check" CHECK ("attempt_count" >= 0);

-- A job's attempt counter can never exceed its retry budget. Without this a bug
-- could dispatch attempt 4 for a job whose max_attempts is 3.
ALTER TABLE "jobs"
  ADD CONSTRAINT "jobs_attempt_count_within_max_check" CHECK ("attempt_count" <= "max_attempts");

-- A command must be a non-empty JSON array whose elements are all strings. An
-- empty argv would make `docker run <image>` fall back to the image's default
-- command, which is not what the student submitted; a non-string element would
-- make the worker invoke the Docker CLI with surprising arguments.
ALTER TABLE "jobs"
  ADD CONSTRAINT "jobs_command_is_string_array_check" CHECK (
    jsonb_typeof("command") = 'array'
    AND jsonb_array_length("command") >= 1
    AND NOT jsonb_path_exists("command", '$[*] ? (@.type() != "string")')
  );

-- Terminal statuses must carry a finish time, and a non-terminal job must not
-- have one.
ALTER TABLE "jobs"
  ADD CONSTRAINT "jobs_finished_at_matches_status_check" CHECK (
    ("status" IN ('SUCCEEDED', 'FAILED', 'CANCELLED')) = ("finished_at" IS NOT NULL)
  ),
  ADD CONSTRAINT "jobs_started_before_finished_check" CHECK (
    "started_at" IS NULL OR "finished_at" IS NULL OR "started_at" <= "finished_at"
  );

-- ---------------------------------------------------------------------------
-- Attempt invariants
-- ---------------------------------------------------------------------------
ALTER TABLE "job_attempts"
  ADD CONSTRAINT "job_attempts_attempt_no_positive_check" CHECK ("attempt_no" >= 1);

-- A closed attempt records when it closed; a RUNNING attempt must not. This is
-- what lets the completion endpoint answer "is this attempt still open?" from
-- the row itself rather than from a separate flag.
ALTER TABLE "job_attempts"
  ADD CONSTRAINT "job_attempts_finished_at_matches_status_check" CHECK (
    ("status" = 'RUNNING') = ("finished_at" IS NULL)
  );

-- ---------------------------------------------------------------------------
-- Lease invariants
-- ---------------------------------------------------------------------------
ALTER TABLE "job_leases"
  ADD CONSTRAINT "job_leases_attempt_no_positive_check" CHECK ("attempt_no" >= 1),
  ADD CONSTRAINT "job_leases_expiry_after_created_check" CHECK ("lease_expires_at" > "created_at");

-- ---------------------------------------------------------------------------
-- Event invariants
--
-- A LOG row names its stream; a STATE row must not carry one. Together with the
-- enum type this makes a malformed event impossible to store.
-- ---------------------------------------------------------------------------
ALTER TABLE "job_events"
  ADD CONSTRAINT "job_events_stream_matches_type_check" CHECK (
    ("type" = 'LOG') = ("stream" IS NOT NULL)
  ),
  ADD CONSTRAINT "job_events_message_not_empty_check" CHECK (length("message") > 0);

-- ---------------------------------------------------------------------------
-- Worker invariants
--
-- Approval state and runtime state are independent axes, but an operator action
-- must be consistent with them: a REVOKED worker always carries a timestamp
-- and is never left looking idle, which would make it appear claimable.
-- ---------------------------------------------------------------------------
ALTER TABLE "workers"
  ADD CONSTRAINT "workers_revoked_at_matches_status_check" CHECK (
    ("approval_status" = 'REVOKED') = ("revoked_at" IS NOT NULL)
  ),
  ADD CONSTRAINT "workers_revoked_is_not_idle_check" CHECK (
    "approval_status" <> 'REVOKED' OR "is_idle" = false
  ),
  ADD CONSTRAINT "workers_capacity_non_negative_check" CHECK (
    "cpu_total" >= 0 AND "mem_total" >= 0
  );

-- ---------------------------------------------------------------------------
-- Heartbeat sanity
-- ---------------------------------------------------------------------------
ALTER TABLE "worker_heartbeats"
  ADD CONSTRAINT "worker_heartbeats_load1_non_negative_check" CHECK ("load1" >= 0),
  ADD CONSTRAINT "worker_heartbeats_active_jobs_non_negative_check" CHECK ("active_jobs" >= 0);

-- ---------------------------------------------------------------------------
-- Queue selection index
--
-- The claim query (src/workers/workers.repository.ts) reads:
--
--   WHERE status = 'QUEUED' AND attempt_count < max_attempts
--   ORDER BY priority DESC, submitted_at ASC
--   FOR UPDATE SKIP LOCKED LIMIT 1
--
-- A partial index over only the queued rows keeps the index small no matter how
-- much job history accumulates, and its column order matches the ORDER BY, so
-- PostgreSQL can walk it in order and stop at the first unlocked row. This is
-- what keeps claim latency inside the NFR-2 budget as the table grows.
-- ---------------------------------------------------------------------------
CREATE INDEX "jobs_claim_queue_idx"
  ON "jobs" ("priority" DESC, "submitted_at" ASC)
  WHERE "status" = 'QUEUED';

-- NOTE: the standalone "job_events_timestamp_idx" (used by the age-based
-- retention purge) is declared with @@index([timestamp]) in schema.prisma, so it
-- is created by the schema-driven migration rather than here. Declaring it in
-- both places would make `prisma migrate dev` report drift.
