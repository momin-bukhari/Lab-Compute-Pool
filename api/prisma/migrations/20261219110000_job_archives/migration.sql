CREATE TYPE "JobArchiveStatus" AS ENUM ('UPLOADING', 'READY', 'EXPIRED');

CREATE TABLE "job_archives" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "owner_id" UUID NOT NULL,
  "job_id" UUID,
  "size_bytes" INTEGER NOT NULL DEFAULT 0,
  "sha256" TEXT NOT NULL DEFAULT '',
  "storage_key" TEXT NOT NULL,
  "status" "JobArchiveStatus" NOT NULL DEFAULT 'UPLOADING',
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "job_archives_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "job_archives_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "job_archives_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "job_archives_job_id_key" ON "job_archives"("job_id");
CREATE UNIQUE INDEX "job_archives_storage_key_key" ON "job_archives"("storage_key");
CREATE INDEX "job_archives_status_expires_at_idx" ON "job_archives"("status", "expires_at");
