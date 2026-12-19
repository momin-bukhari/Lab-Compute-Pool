import {
  CPU_STEP, DEFAULT_CPU, DEFAULT_MEMORY_MB, DEFAULT_SCRIPT, DEFAULT_TIMEOUT_S,
  MAX_CPU, MAX_MEMORY_MB, MAX_TIMEOUT_S, MIN_CPU, MIN_MEMORY_MB, MIN_TIMEOUT_S,
} from './constants';

export interface JobFormValues {
  image: string | null;
  script: string;
  // A ZIP draft stores only the command. The user reselects the file on reload.
  entryCommand?: string | undefined;
  cpu: string;
  memoryMb: string;
  timeoutS: string;
}

type StoredDraft = Partial<Record<keyof JobFormValues, unknown>> & { version?: number };

export const DEFAULT_JOB_FORM: JobFormValues = {
  image: null,
  script: DEFAULT_SCRIPT,
  cpu: String(DEFAULT_CPU),
  memoryMb: String(DEFAULT_MEMORY_MB),
  timeoutS: String(DEFAULT_TIMEOUT_S),
};

function draftKey(userId: string) {
  return `labpool.job-draft.${userId}`;
}

function restoreResource(value: unknown, min: number, max: number, step: number, fallback: string) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return number >= min && number <= max && Number.isInteger(number / step)
    ? String(number)
    : fallback;
}

export function restoreJobFormValues(saved: StoredDraft): JobFormValues {
  return {
    image: typeof saved.image === 'string' && saved.image.trim() ? saved.image : null,
    entryCommand: typeof saved.entryCommand === 'string' ? saved.entryCommand : undefined,
    script: typeof saved.script === 'string' ? saved.script : DEFAULT_JOB_FORM.script,
    cpu: restoreResource(saved.cpu, MIN_CPU, MAX_CPU, CPU_STEP, DEFAULT_JOB_FORM.cpu),
    memoryMb: restoreResource(saved.memoryMb, MIN_MEMORY_MB, MAX_MEMORY_MB, 1, DEFAULT_JOB_FORM.memoryMb),
    timeoutS: restoreResource(saved.timeoutS, MIN_TIMEOUT_S, MAX_TIMEOUT_S, 1, DEFAULT_JOB_FORM.timeoutS),
  };
}

export function readJobDraft(userId: string): JobFormValues | null {
  try {
    const raw = window.localStorage.getItem(draftKey(userId));
    if (raw === null) return null;
    const saved = JSON.parse(raw) as StoredDraft | null;
    return saved?.version === 1 ? restoreJobFormValues(saved) : null;
  } catch {
    return null;
  }
}

export function saveJobDraft(userId: string, { image, script, entryCommand, cpu, memoryMb, timeoutS }: JobFormValues) {
  try {
    window.localStorage.setItem(draftKey(userId), JSON.stringify({ version: 1, image, script, entryCommand, cpu, memoryMb, timeoutS }));
  } catch {
    // The current form still works when browser storage is disabled or full.
  }
}

export function clearJobDraft(userId: string) {
  try {
    window.localStorage.removeItem(draftKey(userId));
  } catch {
    // The form can still be reset when browser storage is disabled.
  }
}
