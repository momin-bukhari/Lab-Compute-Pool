import { cx } from '../lib/cx';
import { MAX_CPU, MAX_MEMORY_MB, MAX_TIMEOUT_S, MIN_CPU, MIN_MEMORY_MB, MIN_TIMEOUT_S } from '../lib/constants';

/**
 * The resource request fields.
 *
 * Three fields in a row: how much CPU, how much memory, and how long the job
 * may run. Each carries a visible label above it and, where the limit is not
 * obvious, a hint underneath. The limits are stated before the student submits
 * rather than as a rejection afterwards.
 */

interface ResourceValues {
  cpu: number;
  memoryMb: number;
  timeoutS: number;
}

/** The field-level errors the API reported, keyed by the API's field names. */
export type ResourceErrors = Partial<
  Record<'cpu' | 'memory_mb' | 'timeout_s', string | undefined>
>;

interface ResourceInputsProps {
  values: ResourceValues;
  onChange: (values: ResourceValues) => void;
  errors?: ResourceErrors | undefined;
  /** Hides the labels' hints, used where the form is shown inline. */
  compact?: boolean;
}

export function ResourceInputs({ values, onChange, errors = {} }: ResourceInputsProps) {
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
      <Field
        id="cpu"
        label="CPU"
        hint="0.5 to 4 vCPU, in half steps"
        error={errors.cpu}
      >
        <input
          id="cpu"
          name="cpu"
          type="number"
          inputMode="decimal"
          min={MIN_CPU}
          max={MAX_CPU}
          step={0.5}
          value={values.cpu}
          onChange={(event) => onChange({ ...values, cpu: Number(event.target.value) })}
          className={inputClass(errors.cpu)}
        />
        <span className="text-xs text-ink-faint">vCPU</span>
      </Field>

      <Field
        id="memory_mb"
        label="Memory"
        hint={`≤ ${MAX_MEMORY_MB} MB, half of a 16 GB machine`}
        error={errors.memory_mb}
      >
        <input
          id="memory_mb"
          name="memory_mb"
          type="number"
          inputMode="numeric"
          min={MIN_MEMORY_MB}
          max={MAX_MEMORY_MB}
          step={1}
          value={values.memoryMb}
          onChange={(event) => onChange({ ...values, memoryMb: Number(event.target.value) })}
          className={inputClass(errors.memory_mb)}
        />
        <span className="text-xs text-ink-faint">MB</span>
      </Field>

      <Field
        id="timeout_s"
        label="Timeout"
        hint={`${MIN_TIMEOUT_S} to ${MAX_TIMEOUT_S} seconds`}
        error={errors.timeout_s}
      >
        <input
          id="timeout_s"
          name="timeout_s"
          type="number"
          inputMode="numeric"
          min={MIN_TIMEOUT_S}
          max={MAX_TIMEOUT_S}
          step={1}
          value={values.timeoutS}
          onChange={(event) => onChange({ ...values, timeoutS: Number(event.target.value) })}
          className={inputClass(errors.timeout_s)}
        />
        <span className="text-xs text-ink-faint">seconds</span>
      </Field>
    </div>
  );
}

interface FieldProps {
  id: string;
  label: string;
  hint?: string | undefined;
  error?: string | undefined;
  children: React.ReactNode;
}

function Field({ id, label, hint, error, children }: FieldProps) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-ink-muted">
        {label}
      </label>
      <div className="flex items-center gap-2">
        {children}
      </div>
      {error ? (
        <p className="text-xs text-failure">{error}</p>
      ) : hint ? (
        <p className="text-xs text-ink-faint">{hint}</p>
      ) : null}
    </div>
  );
}

/** The shared input style, with the error state built in. */
function inputClass(error?: string): string {
  return cx(
    'h-8 w-full rounded-chip border bg-panel px-2 text-sm text-ink',
    'font-mono tabular-nums',
    error ? 'border-failure' : 'border-hairline-strong',
  );
}
