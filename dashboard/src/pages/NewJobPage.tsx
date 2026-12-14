import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { ApiError, getStoredToken } from '../api/client';
import { useCatalogImagesQuery } from '../api/catalog';
import { useJobQuery, useSubmitJobMutation } from '../api/jobs';
import type { JobDetailResponse } from '../api/types';
import { ResourceInputs } from '../components/ResourceInputs';
import type { ResourceErrors } from '../components/ResourceInputs';
import { JOB_TEMPLATES, MAX_SCRIPT_LENGTH } from '../lib/constants';
import { shortDigest } from '../lib/format';
import { cx } from '../lib/cx';
import { clearJobDraft, DEFAULT_JOB_FORM, readJobDraft, restoreJobFormValues, saveJobDraft } from '../lib/jobDraft';
import type { JobFormValues } from '../lib/jobDraft';
import { useAuth } from '../state/auth';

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
  const { user } = useAuth();
  const [params] = useSearchParams();
  const copyId = user ? params.get('copy') ?? '' : '';
  const source = useJobQuery(copyId);
  if (!user) return null;
  if (copyId && source.isPending) {
    return <p role="status" className="px-4 py-6 text-sm text-ink-faint sm:px-6">Loading job to copy…</p>;
  }
  const job = copyId && !source.isError ? source.data : undefined;
  const copyFrom = job && (user.role === 'ADMIN' || job.owner.id === user.id) ? job : undefined;
  return (
    <NewJobForm
      key={user.id}
      userId={user.id}
      copyFrom={copyFrom}
      copyFailed={Boolean(copyId && !copyFrom)}
    />
  );
}

function copiedJobValues(job: JobDetailResponse): JobFormValues {
  const command = job.command ?? [];
  const [executable, option, inlineScript] = command;
  let script = '';
  if ((executable === 'sh' || executable === '/bin/sh') && option === '-c' && command.length === 3) {
    script = inlineScript ?? '';
  } else if (executable) {
    // Preserve the separate arguments from API clients that submit container argv.
    script = `exec ${command.map((argument) => `'${argument.replaceAll("'", "'\\''")}'`).join(' ')}`;
  }
  return restoreJobFormValues({
    script, image: job.image, cpu: String(job.cpu), memoryMb: String(job.memory_mb), timeoutS: String(job.timeout_s),
  });
}

function NewJobForm({ userId, copyFrom, copyFailed }: {
  userId: string;
  copyFrom: JobDetailResponse | undefined;
  copyFailed: boolean;
}) {
  const navigate = useNavigate();
  const images = useCatalogImagesQuery();
  const { sessionToken } = useAuth();
  const submit = useSubmitJobMutation(sessionToken);

  const copy = useMemo(() => copyFrom ? copiedJobValues(copyFrom) : null, [copyFrom]);
  const [restoredDraft] = useState(() => readJobDraft(userId));
  const [draft, setDraft] = useState(restoredDraft ?? copy);
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<ResourceErrors>({});
  const copyConflict = copy && restoredDraft;

  useEffect(() => {
    if (copy && !restoredDraft) {
      saveJobDraft(userId, copy);
      void navigate('/jobs/new', { replace: true });
    }
  }, [copy, restoredDraft, userId, navigate]);

  const values = draft ?? DEFAULT_JOB_FORM;
  const { image: selectedImage, script, cpu, memoryMb, timeoutS } = values;

  const availableImages = images.data?.items;
  const image = selectedImage ?? availableImages?.[0]?.name ?? '';
  const imageApproved = availableImages?.some((item) => item.name === image) ?? false;
  const imageUnavailable = Boolean(selectedImage && availableImages && !imageApproved);

  const updateDraft = (changes: Partial<JobFormValues>) => {
    const next = { ...values, image: image || null, ...changes };
    setDraft(next);
    saveJobDraft(userId, next);
  };

  const discardDraft = () => {
    clearJobDraft(userId);
    setDraft(null);
    setFormError(null);
    setFieldErrors({});
  };

  const scriptLength = script.length;
  const scriptTooLong = scriptLength > MAX_SCRIPT_LENGTH;

  const canSubmit = imageApproved && script.trim().length > 0 && !scriptTooLong && !submit.isPending && !copyConflict;

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!canSubmit) {
      return;
    }

    setFormError(null);
    setFieldErrors({});
    const form = event.currentTarget;
    const submission = {
      image,
      command: ['sh', '-c', script],
      cpu: Number(cpu),
      memory_mb: Number(memoryMb),
      timeout_s: Number(timeoutS),
    };

    try {
      const response = await submit.mutateAsync(submission);
      if (sessionToken !== getStoredToken()) return;
      const currentDraft = readJobDraft(userId);
      if (currentDraft &&
          currentDraft.image === submission.image &&
          currentDraft.script === submission.command[2] &&
          Number(currentDraft.cpu) === submission.cpu &&
          Number(currentDraft.memoryMb) === submission.memory_mb &&
          Number(currentDraft.timeoutS) === submission.timeout_s) {
        clearJobDraft(userId);
      }
      if (form.isConnected) navigate(`/jobs/${response.job_id}`);
    } catch (caught) {
      if (!form.isConnected || sessionToken !== getStoredToken()) return;
      if (caught instanceof ApiError) {
        if (caught.code === 'IMAGE_NOT_ALLOWED') void images.refetch();
        setFieldErrors({
          cpu: caught.detailFor('cpu'),
          memory_mb: caught.detailFor('memory_mb'),
          timeout_s: caught.detailFor('timeout_s'),
        });
        setFormError(caught.message);
      } else {
        setFormError('Could not submit the job. Try again.');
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
    <div className="px-4 py-6 sm:px-6">
      <div className="w-full max-w-[760px]">
        <h1 className="text-2xl font-semibold tracking-tight text-ink">Submit a job</h1>

        {copyConflict ? (
          <div className="mt-4 space-y-2 text-sm text-ink-muted">
            <p>You already have a draft. Replace it with the copied job or keep working on it.</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="ui-button ui-button-secondary" onClick={() => {
                updateDraft(copy);
                void navigate('/jobs/new', { replace: true });
              }}>
                Replace draft
              </button>
              <button type="button" className="ui-button ui-button-secondary" onClick={() => void navigate('/jobs/new', { replace: true })}>
                Keep draft
              </button>
            </div>
          </div>
        ) : null}
        {copyFailed ? (
          <p role="alert" className="mt-4 text-sm text-failure">Could not load the job to copy.</p>
        ) : null}

        <form onSubmit={handleSubmit} className="mt-6 flex flex-col">
          <fieldset disabled={submit.isPending || Boolean(copyConflict)} className="min-w-0">
            {/* IMAGE ---------------------------------------------------------- */}
            <Section label="Image">
              <label htmlFor="image" className="sr-only">
                Image
              </label>
              <select
                id="image"
                name="image"
                value={image}
                onChange={(event) => updateDraft({ image: event.target.value })}
                disabled={images.isLoading || imageOptions.length === 0}
                aria-invalid={imageUnavailable}
                aria-describedby={imageUnavailable ? 'image-unavailable image-note' : 'image-note'}
                className="ui-field w-full max-w-[420px] font-mono disabled:text-ink-faint"
              >
                {imageUnavailable ? <option value={image} disabled>{image} (unavailable)</option> : null}
                {imageOptions.length === 0 && !imageUnavailable ? (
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
              {imageUnavailable ? (
                <p id="image-unavailable" role="alert" className="mt-2 text-xs text-failure">
                  Choose an approved image before submitting this job.
                </p>
              ) : null}
              {images.isError ? (
                <p role="alert" className="mt-2 text-xs text-failure">
                  Could not load images.{' '}
                  <button type="button" className="underline" onClick={() => void images.refetch()}>
                    Try again
                  </button>
                </p>
              ) : null}
              <p id="image-note" className="mt-2 text-xs text-ink-faint">
                Jobs run with no network access. Every dependency must already be inside the image.
              </p>
            </Section>

            {/* SOURCE -------------------------------------------------------- */}
            <Section label="Source">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 sm:flex-nowrap">
                <SegmentedControl
                  label="Source files"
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
              <label htmlFor="job-template" className="mb-1 block text-xs font-medium text-ink-muted">
                Job template
              </label>
              <select
                id="job-template"
                value=""
                onChange={(event) => {
                  const template = JOB_TEMPLATES.find((item) => item.label === event.target.value);
                  if (template && template.script !== script &&
                      (script.length === 0 || window.confirm('Replace the current script with this template?'))) {
                    updateDraft({ script: template.script });
                  }
                }}
                className="ui-field mb-3 w-full max-w-[420px]"
              >
                <option value="">Choose a template…</option>
                {JOB_TEMPLATES.map(({ label }) => <option key={label}>{label}</option>)}
              </select>
              <label htmlFor="script" className="sr-only">
                Script
              </label>
              <textarea
                id="script"
                name="script"
                rows={8}
                spellCheck={false}
                value={script}
                onChange={(event) => updateDraft({ script: event.target.value })}
                aria-invalid={scriptTooLong}
                aria-describedby={scriptTooLong ? 'script-limit' : 'script-length'}
                className="ui-field transcript block w-full resize-y"
              />

              <div className="mt-2 flex justify-end">
                <span
                  id="script-length"
                  className={cx(
                    'py-1 font-mono text-xs tabular-nums',
                    scriptTooLong ? 'text-failure' : 'text-ink-faint',
                  )}
                >
                  {scriptLength} / {MAX_SCRIPT_LENGTH}
                  <span className="sr-only"> characters</span>
                </span>
              </div>
              {scriptTooLong ? (
                <p id="script-limit" className="mt-2 text-xs text-failure">
                  Shorten the script to {MAX_SCRIPT_LENGTH} characters or fewer.
                </p>
              ) : null}
            </Section>

            {/* RESOURCES ----------------------------------------------------- */}
            <Section label="Resources">
              <ResourceInputs
                values={{ cpu, memoryMb, timeoutS }}
                onChange={updateDraft}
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

            <div className="mt-2 flex flex-wrap gap-2 border-t border-hairline pt-4">
              <button
                type="submit"
                disabled={!canSubmit}
                className="ui-button ui-button-primary max-sm:w-full"
              >
                {submit.isPending ? 'Submitting…' : 'Submit job'}
              </button>
              {draft ? (
                <button type="button" onClick={discardDraft} className="ui-button ui-button-secondary max-sm:w-full">
                  Discard draft
                </button>
              ) : null}
            </div>
          </fieldset>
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
  label: string;
  className?: string;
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
export function SegmentedControl({ label, className, options, value, onChange }: SegmentedControlProps) {
  return (
    <div
      role="group"
      aria-label={label}
      className={cx('inline-flex max-w-full flex-wrap gap-0.5 rounded-chip border border-hairline-strong bg-panel p-0.5', className)}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            disabled={option.disabled}
            aria-pressed={active}
            title={option.disabled ? 'Not available in this version' : undefined}
            onClick={() => onChange(option.value)}
            className={cx(
              'min-h-8 rounded-[2px] px-2 py-1 text-xs',
              active
                ? 'bg-accent-tint font-medium text-accent'
                : option.disabled
                  ? 'cursor-not-allowed text-ink-faint/60'
                  : 'text-ink-muted hover:bg-canvas hover:text-ink',
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
