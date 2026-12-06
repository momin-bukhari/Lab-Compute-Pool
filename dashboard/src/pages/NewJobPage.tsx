import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { ApiError } from '../api/client';
import { useCatalogImagesQuery } from '../api/catalog';
import { useSubmitJobMutation } from '../api/jobs';
import { ResourceInputs } from '../components/ResourceInputs';
import type { ResourceErrors } from '../components/ResourceInputs';
import {
  DEFAULT_CPU,
  DEFAULT_MEMORY_MB,
  DEFAULT_SCRIPT,
  DEFAULT_TIMEOUT_S,
  MAX_SCRIPT_LENGTH,
  STARTER_SCRIPTS,
} from '../lib/constants';
import { shortDigest } from '../lib/format';
import { cx } from '../lib/cx';

/**
 * The submit form.
 *
 * One column, four sections, and no cards. The order is the order of the
 * decision a student makes: which image, where the code comes from, what it
 * does, and how much of the machine it needs.
 *
 * The script travels inline as the argument of `sh -c`, which is the honest
 * shape of the current API: there is no archive relay yet, so the script is
 * bounded at 4096 characters and the form says so with a live counter rather
 * than after the fact.
 */
export function NewJobPage() {
  const navigate = useNavigate();
  const images = useCatalogImagesQuery();
  const submit = useSubmitJobMutation();

  const [selectedImage, setSelectedImage] = useState<string | null>(null);
  const [script, setScript] = useState(DEFAULT_SCRIPT);
  const [cpu, setCpu] = useState(DEFAULT_CPU);
  const [memoryMb, setMemoryMb] = useState(DEFAULT_MEMORY_MB);
  const [timeoutS, setTimeoutS] = useState(DEFAULT_TIMEOUT_S);
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<ResourceErrors>({});

  // The first allow-listed image is selected until the student chooses one.
  // Deriving it rather than storing it means the picker is correct the moment
  // the catalog arrives, without an effect that writes state after a render.
  const availableImages = images.data?.items;
  const image = availableImages?.find((item) => item.name === selectedImage)?.name
    ?? availableImages?.[0]?.name
    ?? '';

  const scriptLength = script.length;
  const scriptTooLong = scriptLength > MAX_SCRIPT_LENGTH;

  const canSubmit = Boolean(image) && script.trim().length > 0 && !scriptTooLong && !submit.isPending;

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!canSubmit) {
      return;
    }

    setFormError(null);
    setFieldErrors({});

    try {
      const response = await submit.mutateAsync({
        image,
        command: ['sh', '-c', script],
        cpu,
        memory_mb: memoryMb,
        timeout_s: timeoutS,
      });
      navigate(`/jobs/${response.job_id}`);
    } catch (caught) {
      if (caught instanceof ApiError) {
        setFieldErrors({
          cpu: caught.detailFor('cpu'),
          memory_mb: caught.detailFor('memory_mb'),
          timeout_s: caught.detailFor('timeout_s'),
        });
        setFormError(caught.message);
      } else {
        setFormError('The pool did not respond. Retry in 4s.');
      }
    }
  };

  const imageOptions = useMemo(
    () =>
      images.data?.items.map((item) => ({
        name: item.name,
        label: item.digest ? `${item.name}  ${shortDigest(item.digest)}` : item.name,
      })) ?? [],
    [images.data],
  );

  return (
    <div className="px-6 py-6">
      <div className="w-full max-w-[760px]">
        <h1 className="text-2xl font-semibold tracking-tight text-ink">Submit a job</h1>

        <form onSubmit={handleSubmit} className="mt-6 flex flex-col">
          {/* IMAGE ---------------------------------------------------------- */}
          <Section label="Image">
            <label htmlFor="image" className="sr-only">
              Image
            </label>
            <select
              id="image"
              name="image"
              value={image}
              onChange={(event) => setSelectedImage(event.target.value)}
              disabled={images.isLoading || imageOptions.length === 0}
              className="h-8 w-full max-w-[420px] rounded-chip border border-hairline-strong bg-panel px-2 font-mono text-sm text-ink disabled:text-ink-faint"
            >
              {imageOptions.length === 0 ? (
                <option value="">
                  {images.isPending ? 'Loading images…' : 'No allow-listed image'}
                </option>
              ) : (
                imageOptions.map((option) => (
                  <option key={option.name} value={option.name}>
                    {option.label}
                  </option>
                ))
              )}
            </select>
            {images.isError ? (
              <p role="alert" className="mt-2 text-xs text-failure">
                Could not load images.{' '}
                <button type="button" className="underline" onClick={() => void images.refetch()}>
                  Try again
                </button>
              </p>
            ) : null}
            <p className="mt-2 text-xs text-ink-faint">
              Jobs run with no network access. Every dependency must already be inside the image.
            </p>
          </Section>

          {/* SOURCE -------------------------------------------------------- */}
          <Section label="Source">
            <div className="flex items-center gap-4">
              <SegmentedControl
                options={[
                  { value: 'none', label: 'No source files' },
                  { value: 'archive', label: 'Upload archive', disabled: true },
                ]}
                value="none"
                onChange={() => undefined}
              />
              <span className="text-xs text-ink-faint">
                Archive upload is not available in this version. The script below is the whole job.
              </span>
            </div>
          </Section>

          {/* COMMAND ------------------------------------------------------- */}
          <Section label="Command">
            <label htmlFor="script" className="sr-only">
              Script
            </label>
            <textarea
              id="script"
              name="script"
              rows={8}
              spellCheck={false}
              value={script}
              onChange={(event) => setScript(event.target.value)}
              className="transcript w-full resize-y rounded-chip border border-hairline-strong bg-panel px-2 py-1.5 text-ink"
            />

            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
              {STARTER_SCRIPTS.map((starter) => (
                <button
                  key={starter.label}
                  type="button"
                  title={starter.purpose}
                  onClick={() => setScript(starter.script)}
                  className="text-xs text-ink-muted underline decoration-hairline-strong hover:text-ink hover:decoration-ink"
                >
                  {starter.label}
                </button>
              ))}
            </div>

            <div className="mt-1 flex justify-end">
              <span
                className={cx(
                  'font-mono text-xs tabular-nums',
                  scriptTooLong ? 'text-failure' : 'text-ink-faint',
                )}
              >
                {scriptLength} / {MAX_SCRIPT_LENGTH}
              </span>
            </div>
            {scriptTooLong ? (
              <p className="text-right text-xs text-failure">
                The script travels inline as a single argument and is limited to {MAX_SCRIPT_LENGTH}{' '}
                characters.
              </p>
            ) : null}
          </Section>

          {/* RESOURCES ----------------------------------------------------- */}
          <Section label="Resources">
            <ResourceInputs
              values={{ cpu, memoryMb, timeoutS }}
              onChange={(values) => {
                setCpu(values.cpu);
                setMemoryMb(values.memoryMb);
                setTimeoutS(values.timeoutS);
              }}
              errors={fieldErrors}
            />
            <p className="mt-3 text-xs text-ink-faint">
              The pool schedules whole jobs. A job waits for a machine with room for its entire
              request, so a large request waits longer than a small one.
            </p>
          </Section>

          {formError ? (
            <p role="alert" className="mt-4 text-sm text-failure">
              {formError}
            </p>
          ) : null}

          <div className="mt-6">
            <button
              type="submit"
              disabled={!canSubmit}
              className="h-8 rounded-chip bg-accent px-3 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-hairline-strong"
            >
              {submit.isPending ? 'Submitting…' : 'Submit job'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** A titled section, separated from the one above it by a hairline. */
function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section className="border-t border-hairline py-5 first:border-t-0 first:pt-0">
      <h2 className="mb-2 text-xs font-semibold uppercase tracking-[0.08em] text-ink-faint">
        {label}
      </h2>
      {children}
    </section>
  );
}

interface SegmentedOption {
  value: string;
  label: string;
  /** A segment that is shown but cannot be chosen. */
  disabled?: boolean;
}

interface SegmentedControlProps {
  options: SegmentedOption[];
  value: string;
  onChange: (value: string) => void;
}

/**
 * A segmented control.
 *
 * The active segment is the accent tint rather than a solid fill, so the
 * control reads as part of the page's chrome rather than as a button.
 */
export function SegmentedControl({ options, value, onChange }: SegmentedControlProps) {
  return (
    <div className="inline-flex rounded-chip border border-hairline-strong bg-panel p-px">
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            disabled={option.disabled}
            title={option.disabled ? 'Not available in this version' : undefined}
            onClick={() => onChange(option.value)}
            className={cx(
              'rounded-[2px] px-2 py-1 text-xs',
              active
                ? 'bg-accent-tint font-medium text-accent'
                : option.disabled
                  ? 'cursor-not-allowed text-ink-faint/60'
                  : 'text-ink-muted hover:text-ink',
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
