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

/** The script the form opens with. */
export const DEFAULT_SCRIPT = 'printf "%s\\n" "Hello from the Lab Compute Pool!"';

/** Editable examples using the POSIX shell and utilities available in Alpine. */
export const JOB_TEMPLATES = [
  {
    label: 'Hello World',
    script: DEFAULT_SCRIPT,
  },
  {
    label: 'Basic System Information',
    script: ['uname -srm', 'id'].join('\n'),
  },
  {
    label: 'Mathematical Calculation',
    script: [
      'total=0',
      'for n in 1 2 3 4 5; do',
      '  total=$((total + n * n))',
      'done',
      'printf "Sum of squares from 1 to 5: %s\\n" "$total"',
    ].join('\n'),
  },
  {
    label: 'Simulated Long-Running Job',
    script: [
      'for step in 1 2 3 4 5; do',
      '  printf "Step %s of 5\\n" "$step"',
      '  sleep 5',
      'done',
      'printf "%s\\n" "Finished"',
    ].join('\n'),
  },
] as const;
