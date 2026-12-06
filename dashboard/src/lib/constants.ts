/**
 * Limits and starter content for the submit form.
 *
 * The numeric limits are the API's own, copied from
 * `api/src/config/job-limits.ts`. The form has to state them before the server
 * does, because a student who is told the limit only after pressing submit has
 * already lost the work they typed.
 */

/** Smallest CPU request accepted, in vCPU. */
export const MIN_CPU = 0.5;

/** Largest CPU request accepted, in vCPU. */
export const MAX_CPU = 4;

/** Granularity of a CPU request, in vCPU. */
export const CPU_STEP = 0.5;

/** Smallest memory request accepted, in megabytes. */
export const MIN_MEMORY_MB = 1;

/** Largest memory request accepted, in megabytes. */
export const MAX_MEMORY_MB = 8192;

/** Shortest job timeout accepted, in seconds. */
export const MIN_TIMEOUT_S = 60;

/** Longest job timeout accepted, in seconds. */
export const MAX_TIMEOUT_S = 86_400;

/**
 * Longest script accepted, in characters.
 *
 * The script travels inline as a single `sh -c` argument, so it is bounded by
 * the API's per-argument limit rather than by anything the dashboard chooses.
 */
export const MAX_SCRIPT_LENGTH = 4096;

/** Default CPU request. */
export const DEFAULT_CPU = 1;

/** Default memory request, in megabytes. */
export const DEFAULT_MEMORY_MB = 512;

/** Default job timeout, in seconds. */
export const DEFAULT_TIMEOUT_S = 300;

/** One starter script offered on the submit form. */
export interface StarterScript {
  /** A short label, shown as a plain text link. */
  label: string;
  /** The script itself. */
  script: string;
  /** What the script demonstrates, shown as the link's title. */
  purpose: string;
}

/**
 * Starter scripts that run in `alpine:3` and do something worth watching.
 *
 * These are the scripts a new student clicks first, so each one proves a
 * different property of the pool: that it runs, that it streams, and that it is
 * isolated.
 */
export const STARTER_SCRIPTS: StarterScript[] = [
  {
    label: 'hello from the pool',
    purpose: 'Report the machine, the user and the core count',
    script: 'echo "hello from the lab pool"; uname -a; id -u; nproc',
  },
  {
    label: 'step counter (shows live tail)',
    purpose: 'Produce output slowly enough to watch it arrive',
    script: 'for i in $(seq 1 5); do echo "step $i"; sleep 2; done',
  },
  {
    label: 'prove no network',
    purpose: 'Show that the container has no outbound access',
    script: 'wget -qO- https://example.com || echo "no network — expected"',
  },
];

/** The script the form opens with. */
export const DEFAULT_SCRIPT = STARTER_SCRIPTS[0]?.script ?? 'echo hello';
