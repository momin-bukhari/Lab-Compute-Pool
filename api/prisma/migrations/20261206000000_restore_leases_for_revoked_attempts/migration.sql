-- Older versions deleted a worker's lease on revocation. Restore already
-- expired leases for the stranded attempts so the reaper handles them normally.
INSERT INTO job_leases (job_id, worker_id, attempt_no, lease_expires_at, created_at, updated_at)
SELECT j.id, a.worker_id, a.attempt_no, now(), now() - interval '1 millisecond', now()
FROM jobs j
JOIN job_attempts a ON a.job_id = j.id AND a.attempt_no = j.attempt_count
JOIN workers w ON w.id = a.worker_id
WHERE j.status = 'RUNNING' AND a.status = 'RUNNING' AND w.approval_status = 'REVOKED'
ON CONFLICT (job_id) DO NOTHING;
