# Lab Compute Pool — User Interaction & System Walkthrough

Companion to `LabComputePool_Architecture.md`: that report records *why* the system is shaped the way it is (DR-1…DR-10); this document specifies *what using it feels like* — for the worker on a lab machine, the student in the browser, and the lab admin — with every walkthrough-level fork reasoned through explicitly: context → options → tradeoff → decision.

## Decisions already finalized with the user

| Fork | Decision |
|---|---|
| Contention when someone logs in mid-job | **Keep running, niced** — claim loop stops instantly, container keeps running with lowered cgroup CPU weight, memory capped at admission for user headroom; nothing is killed |
| Worker install method | **One-shot idempotent script** per machine (alternatives Ansible / .deb repo recorded as rejected options) |
| Windows reality | **Linux path + appendix** — main story stays Linux+Docker per assignment scope; doc notes machines run Windows today (onboarding includes installing Linux) and Appendix A sketches a Windows-native variant as explicitly out-of-scope-for-v1 |

## Document outline

Header mirrors the architecture report (course line, status "companion walkthrough — decisions finalized").

1. **How to read this** — companion to `LabComputePool_Architecture.md`; cross-references DR-x/FR-x/NFR-x instead of restating their analysis.
2. **The system at a glance** — one-paragraph life of a job; the three actors (student/browser, lab admin/portal+shell, lab machine/worker agent) and what each may do.
3. **The worker agent: form on the machine** *(answers: "in what form does the background task run")*
   - Single static Go binary, no runtime deps; runs as a **systemd system service** under a dedicated `labpool` service account; journald logs; `/etc/labpool/worker.toml` config; `/var/lib/labpool/outputs/<job-id>/` scratch space.
   - **Options table + tradeoffs:** systemd host service (chosen) vs cron/timer vs tmux/screen vs agent-inside-container (rejected: needs docker.sock mount → violates DR-2 hardening; cron can't hold long-lived state; tmux not boot-safe). → mini decision record W-DR1.
   - Worker state machine: `unapproved → idle-polling → running` ; idle gate per DR-7 (no interactive session AND load1 < threshold sustained 10 min).
   - **How it "listens" to the NestJS API:** outbound-only loop — heartbeat 5 s, claim poll 5 s, log batches ~1 s (≤512 lines and ≤60 KB serialised per request, split when larger); backoff + local log buffering when API is unreachable; lease-ownership check before reporting (at-least-once per DR-9). Why not WebSocket / LISTEN-NOTIFY: pointer to DR-1 + NFR-6.
4. **Installing a machine into the pool** *(answers: "installation process")*
   - "Current state" note: labs run Windows today → onboarding step 0 is installing Linux (reimage or dual-boot); v1 supports Linux only (Appendix A covers the Windows-native sketch).
   - Prereq checklist (Linux, Docker Engine, rootless mode verified, egress to API + registry).
   - The script step-by-step: verify prereqs → create `labpool` account → install binary → write config with admin-issued **one-time enroll token** → enable+start unit → `POST /workers/enroll` → machine token stored root-only → appears "pending" in admin portal → admin approves → heartbeats green, pre-pulls allow-listed images. Re-run = idempotent upgrade path.
   - **Options table + tradeoffs:** one-shot script (chosen) vs Ansible playbook vs .deb + apt repo. → W-DR2.
5. **Life of a job, end to end** *(answers: "in what form a task runs" and "how the response is returned")*
   - ASCII sequence diagram: Student → Caddy → API → Postgres ↔ Worker → Docker.
   - Numbered narrative tracking architecture §2.4 exactly (submit → validate → queued → claim with `FOR UPDATE SKIP LOCKED` + fair-share admission → attempt + lease → hardened `docker run` → log batches/heartbeat → complete with exit code + output manifest → reaper/retry ≤ 3).
   - Input handoff: the claim response carries the job spec plus a short-lived, scope-limited URL; the worker downloads the submitted source archive over its outbound connection, mounts it read-only at `/work`, and gives the container a writable `/out` for results.
   - Task form: table of enforced container flags (`--network none`, `--cpus`, `--memory`, `--pids-limit`, `--read-only`+tmpfs, `--cap-drop ALL`, `no-new-privileges`, non-root user, timeout kill) on a rootless/userns engine (DR-2 pointer).
   - Response return: exit code + state from `job_events` (Postgres, 30-day TTL, owner/admin only); live log tail via SSE while running; **output download relay** — the API cannot open connections to workers (no inbound ports, NFR-6), so a download request is queued as a pending task that rides the worker's 5 s poll loop, and the worker streams the file back through the API; outputs live on worker disk until the 30-day purge and are lost if the machine dies or is reimaged first (DR-4 residual risk, accepted). Failure story: lease lapse → requeue → attempt 2 elsewhere → failed after 3 with reason.
6. **Student interaction walkthrough** *(answers: "how does a student submit with a resource request")*
   - Login (SSO or local per DR-6).
   - **Submission — `POST /jobs` (multipart), four inputs:** (1) **image** — dropdown of admin-approved images pinned by digest, required; since jobs run with `--network none`, every dependency must already be inside the image (no `pip install` / `git clone` at runtime); (2) **source + input upload** — tar/zip with a size cap (~200 MB), stored server-side; (3) **command** — executed with the upload mounted read-only at `/work`; (4) **resource request** — CPU 0.5–4 vCPU, memory ≤ ~half machine (the admission cap that makes the contention policy safe), timeout; validated inline at submit → `202 {job_id}`. Guiding principle the doc states: **the environment is vetted, the code is sandboxed** — code changes never need re-approval.
   - **Rejected submission models (with reasons):** code baked into images (every edit → rebuild + admin re-approval); student-supplied arbitrary images (build abuse, unvetted supply chain); pushing outputs to the API at completion (instant downloads, but the API disk becomes an accidental object store — MinIO is the recorded DR-4 upgrade path).
   - Dashboard: job list with status chips (queued/running/retrying/succeeded/failed), machine name, timings; job detail with live SSE log tail and cancel.
   - Fairness as the student experiences it: ≤ 2 concurrent jobs, ≤ 25 % pool CPU while others wait (FR-4) — what "queued (fair-share)" looks like.
7. **Contention: someone needs the machine mid-job** *(answers: "what if someone tries to use the machine")*
   - Timeline of the chosen policy: login detected → claim loop off instantly → running container's cgroup CPU weight lowered → job finishes normally → logout → 10 min quiet → polling resumes.
   - **Options table + tradeoffs:** keep-niced (chosen) vs `docker pause` (RAM stays held, finish time stretches) vs kill+requeue (lost progress, contradicts the "no lost work" objective, DR-9 caveat). → W-DR3.
   - Why it's safe: admission-time memory cap leaves interactive headroom; worker itself is a few MB; the running student's job continues logging (submitter sees slower progress, not failure).
8. **Lab admin responsibilities & interaction** *(answers: "responsibility of lab admin")*
   - Responsibility table mapped to FR-7: onboard/approve/revoke machines, issue one-time tokens, maintain image allow-list (add by digest, block), monitor pool (admin views + Grafana panels: queue length, utilization, worker health, per-user share), handle hardware faults, verify 30-day purge.
   - Admin portal walkthrough + a short "week in the life" checklist.
9. **Walkthrough decision records** — W-DR1 daemon form, W-DR2 install method, W-DR3 contention policy, W-DR4 OS reality (Linux target vs Windows-today → Appendix A). Same context → options → tradeoff → decision → residual-risk format as the architecture report.
10. **Scenario appendix** — three short narratives: (S1) nightly ML training submitted from a dorm room; (S2) morning class arrives mid-job (contention policy in action); (S3) admin onboards a new machine and allow-lists an image.
11. **Appendix A — Windows-today reality (out of scope for v1)** — sketch of a Windows-native worker (Windows service + Docker Desktop/WSL2, NSSM/scheduled-task install, different idle detection) with a tradeoff table; explicitly marked as contradicting the assignment's out-of-scope list, kept as future work only.

## Reuse / consistency sources

- Decisions, flags, API surface, and data model come from `LabComputePool_Architecture.md` §2.2–2.4 and DR-1…DR-10 — cite, don't re-derive.
- Numbers must match exactly: 5 s claim poll & heartbeat, ≤ 3 attempts, 10 min idle, 30-day retention, ≤ 2 jobs/student, ≤ 25 % pool CPU, no inbound ports (NFR-6), NFR-1 ≤ 10 s start.

## Verification

1. Cross-check every number/flag against `LabComputePool_Architecture.md` — zero contradictions.
2. Confirm the doc explicitly answers all nine questions from the request (worker form, install, API listening, mid-job contention, task form, submission w/ resource request, response return, admin duties, interaction flow).
3. Confirm the three user decisions (keep-niced, one-shot script, Linux+appendix) appear as the committed choices with rejected alternatives visible.
4. Read-through for internal link/DR-x reference correctness.
