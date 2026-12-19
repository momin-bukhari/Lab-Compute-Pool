import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { JobDetailResponse } from '../api/types';
import { DEFAULT_SCRIPT, JOB_TEMPLATES } from '../lib/constants';
import { saveJobDraft } from '../lib/jobDraft';
import { NewJobPage } from './NewJobPage';

const { submit, session, loadJob } = vi.hoisted(() => ({
  submit: vi.fn(), session: { id: 'student-a', role: 'STUDENT', token: 'session-a' }, loadJob: vi.fn(),
}));

vi.mock('../api/catalog', () => ({
  useCatalogImagesQuery: () => ({
    data: { items: [{ name: 'alpine:3', digest: null }, { name: 'alpine:3.22', digest: null }] },
  }),
}));

vi.mock('../api/jobs', () => ({
  useJobQuery: loadJob,
  useSubmitJobMutation: () => ({ mutateAsync: submit, isPending: false }),
}));

vi.mock('../state/auth', () => ({ useAuth: () => ({ user: session, sessionToken: session.token }) }));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  submit.mockReset();
  loadJob.mockReset().mockReturnValue({});
  session.id = 'student-a';
  session.token = 'session-a';
  localStorage.clear();
  localStorage.setItem('labpool.access_token', session.token);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  renderForm();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderForm(key = 'new-job', path = '/jobs/new') {
  act(() => root.render(createElement(MemoryRouter, { key, initialEntries: [path] }, createElement(NewJobPage))));
}

function selectValue(id: string, value: string) {
  const select = container.querySelector<HTMLSelectElement>(id)!;
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function chooseTemplate(label: string) {
  selectValue('#job-template', label);
}

function editField(id: string, value: string) {
  const field = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(id)!;
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function editScript(value: string) {
  editField('#script', value);
}

it('offers all four templates and loads one into an empty editable script without submitting', () => {
  const select = container.querySelector<HTMLSelectElement>('#job-template')!;
  expect(Array.from(select.options).slice(1).map((option) => option.text)).toEqual([
    'Hello World', 'Basic System Information', 'Mathematical Calculation', 'Simulated Long-Running Job',
  ]);

  const confirm = vi.spyOn(window, 'confirm');
  editScript('');
  chooseTemplate('Mathematical Calculation');
  expect(confirm).not.toHaveBeenCalled();
  expect(container.querySelector('textarea')?.value).toBe(JOB_TEMPLATES[2].script);
  editScript('echo my edited script');
  expect(container.querySelector('textarea')?.value).toBe('echo my edited script');
  expect(submit).not.toHaveBeenCalled();
});

it('keeps a non-empty script until replacement is confirmed', () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const editor = container.querySelector('textarea')!;

  chooseTemplate('Simulated Long-Running Job');
  expect(editor.value).toBe(DEFAULT_SCRIPT);

  confirm.mockReturnValue(true);
  chooseTemplate('Simulated Long-Running Job');
  expect(editor.value).toBe(JOB_TEMPLATES[3].script);
  expect(submit).not.toHaveBeenCalled();
});

it('submits the edited script only when the student submits the form', async () => {
  submit.mockResolvedValue({ job_id: 'new-job' });
  editScript('echo manual submission');

  await act(async () => container.querySelector('form')!.requestSubmit());

  expect(submit).toHaveBeenCalledExactlyOnceWith({
    image: 'alpine:3', command: ['sh', '-c', 'echo manual submission'],
    cpu: 1, memory_mb: 512, timeout_s: 300,
  });
});

it('restores all fields on remount and scopes the form to the signed-in student', () => {
  selectValue('#image', 'alpine:3.22');
  editScript('echo private draft');
  editField('#cpu', '2.5');
  editField('#memory_mb', '1024');
  editField('#timeout_s', '120');
  expect(JSON.parse(localStorage.getItem('labpool.job-draft.student-a')!)).toEqual({
    version: 1, image: 'alpine:3.22', script: 'echo private draft', cpu: '2.5', memoryMb: '1024', timeoutS: '120',
  });

  renderForm('remount');
  const value = (id: string) => container.querySelector<HTMLInputElement>(id)?.value;
  expect(['#image', '#script', '#cpu', '#memory_mb', '#timeout_s'].map(value)).toEqual([
    'alpine:3.22', 'echo private draft', '2.5', '1024', '120',
  ]);

  session.id = 'student-b';
  renderForm('remount');
  expect(value('#script')).toBe(DEFAULT_SCRIPT);
  editScript('echo another draft');

  session.id = 'student-a';
  renderForm('remount');
  expect(value('#script')).toBe('echo private draft');
  const discard = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Discard draft');
  act(() => discard!.click());
  expect(value('#script')).toBe(DEFAULT_SCRIPT);
  expect(localStorage.getItem('labpool.job-draft.student-a')).toBeNull();
  expect(localStorage.getItem('labpool.job-draft.student-b')).toContain('echo another draft');
});

it('restores a template and validates saved resources and image against current choices', () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  chooseTemplate('Mathematical Calculation');
  renderForm('template draft');
  expect(container.querySelector('textarea')?.value).toBe(JOB_TEMPLATES[2].script);

  localStorage.setItem('labpool.job-draft.student-a', JSON.stringify({
    version: 1, image: 'retired:1', script: 'echo older draft', cpu: '0.7', memoryMb: '999999', timeoutS: 'NaN',
  }));
  renderForm('outdated values');
  const button = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(button.disabled).toBe(true);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Choose an approved image');
  expect(['#cpu', '#memory_mb', '#timeout_s'].map((id) => container.querySelector<HTMLInputElement>(id)?.value))
    .toEqual(['1', '512', '300']);
  selectValue('#image', 'alpine:3');
  expect(button.disabled).toBe(false);
});

it('keeps a draft after a failed submission and clears it after success', async () => {
  editScript('echo retry me');
  const form = container.querySelector('form')!;
  submit.mockRejectedValueOnce(new Error('network failure')).mockResolvedValueOnce({ job_id: 'new-job' });
  await act(async () => form.requestSubmit());
  expect(localStorage.getItem('labpool.job-draft.student-a')).toContain('echo retry me');
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not submit');

  await act(async () => form.requestSubmit());
  expect(localStorage.getItem('labpool.job-draft.student-a')).toBeNull();
});

it('preserves a newer draft written in another tab while the older version submits', async () => {
  editScript('echo original');
  const form = container.querySelector('form')!;
  let finishSubmission!: (value: { job_id: string }) => void;
  submit.mockReturnValueOnce(new Promise((resolve) => { finishSubmission = resolve; }));

  act(() => form.requestSubmit());
  expect(submit).toHaveBeenCalledWith({
    image: 'alpine:3', command: ['sh', '-c', 'echo original'], cpu: 1, memory_mb: 512, timeout_s: 300,
  });

  saveJobDraft('student-a', {
    image: 'alpine:3.22', script: 'echo newer', cpu: '2', memoryMb: '1024', timeoutS: '600',
  });
  await act(async () => { finishSubmission({ job_id: 'old-job' }); });
  expect(JSON.parse(localStorage.getItem('labpool.job-draft.student-a')!)).toMatchObject({
    image: 'alpine:3.22', script: 'echo newer', cpu: '2', memoryMb: '1024', timeoutS: '600',
  });
});

it('clears a matching draft after submission and retains it on failure', async () => {
  editScript('echo submitted');
  submit.mockResolvedValueOnce({ job_id: 'new-job' });
  await act(async () => container.querySelector('form')!.requestSubmit());
  expect(localStorage.getItem('labpool.job-draft.student-a')).toBeNull();

  renderForm('failed retry');
  editScript('echo keep after failure');
  submit.mockRejectedValueOnce(new Error('network failure'));
  await act(async () => container.querySelector('form')!.requestSubmit());
  expect(localStorage.getItem('labpool.job-draft.student-a')).toContain('echo keep after failure');
});

it('continues to work with malformed, unsupported, or inaccessible storage', () => {
  for (const [index, saved] of ['{', '{"version":0,"script":"old"}'].entries()) {
    localStorage.setItem('labpool.job-draft.student-a', saved);
    renderForm(`invalid ${index}`);
    expect(container.querySelector('textarea')?.value).toBe(DEFAULT_SCRIPT);
  }

  vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new Error('Access denied'); });
  renderForm('storage disabled');
  editScript('echo still editable');
  expect(container.querySelector('textarea')?.value).toBe('echo still editable');
});

const original = {
  job_id: 'original-job', image: 'alpine:3.22', command: ['sh', '-c', 'echo previous run'],
  cpu: 2.5, memory_mb: 1024, timeout_s: 120, owner: { id: 'student-a' },
} satisfies Partial<Omit<JobDetailResponse, 'owner'>> & { owner: Pick<JobDetailResponse['owner'], 'id'> };

function copyJob(overrides: Partial<typeof original> = {}, key = 'copy-job') {
  loadJob.mockImplementation((id: string) => ({ data: id === original.job_id ? { ...original, ...overrides } : undefined }));
  renderForm(key, `/jobs/new?copy=${original.job_id}`);
}

it('prefills and saves the copied configuration and waits for explicit submission', async () => {
  copyJob();
  const value = (id: string) => container.querySelector<HTMLInputElement>(id)?.value;
  expect(['#image', '#script', '#cpu', '#memory_mb', '#timeout_s'].map(value)).toEqual([
    'alpine:3.22', 'echo previous run', '2.5', '1024', '120',
  ]);
  expect(submit).not.toHaveBeenCalled();

  renderForm('reload after copy');
  expect(value('#script')).toBe('echo previous run');
  editScript('echo edited copy');
  submit.mockResolvedValue({ job_id: 'new-job' });
  await act(async () => container.querySelector('form')!.requestSubmit());
  expect(submit).toHaveBeenCalledExactlyOnceWith({
    image: 'alpine:3.22', command: ['sh', '-c', 'echo edited copy'], cpu: 2.5, memory_mb: 1024, timeout_s: 120,
  });
  expect(original.command).toEqual(['sh', '-c', 'echo previous run']);
});

it('keeps an existing draft until the student chooses to replace it', () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  chooseTemplate('Mathematical Calculation');
  copyJob();
  const button = (label: string) => Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.trim() === label)!;
  expect(container.querySelector('textarea')?.value).toBe(JOB_TEMPLATES[2].script);
  act(() => button('Keep draft').click());
  expect(container.querySelector('textarea')?.value).toBe(JOB_TEMPLATES[2].script);

  copyJob({}, 'copy again');
  act(() => button('Replace draft').click());
  expect(container.querySelector('textarea')?.value).toBe('echo previous run');
  expect(localStorage.getItem('labpool.job-draft.student-a')).toContain('echo previous run');
  expect(submit).not.toHaveBeenCalled();
});

it('requires an approved replacement for a retired image and quotes separate command arguments', () => {
  copyJob({ image: 'retired:1', command: ['printf', '%s\\n', "it's $literal"] });
  expect(container.querySelector('textarea')?.value).toBe("exec 'printf' '%s\\n' 'it'\\''s $literal'");
  const button = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(button.disabled).toBe(true);
  selectValue('#image', 'alpine:3');
  expect(button.disabled).toBe(false);
});

it('never prefills another student’s configuration', () => {
  copyJob({ owner: { id: 'student-b' } });
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not load the job');
  expect(container.querySelector('textarea')?.value).toBe(DEFAULT_SCRIPT);
  expect(localStorage.getItem('labpool.job-draft.student-b')).toBeNull();
});

it('checks ZIP and entry command, then submits the selected file with separate arguments', async () => {
  const upload = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Upload ZIP')!;
  act(() => upload.click());
  const fileInput = container.querySelector<HTMLInputElement>('#archive')!;
  const button = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  function selectFile(file: File) {
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    act(() => fileInput.dispatchEvent(new Event('change', { bubbles: true })));
  }

  editField('[aria-label="Entry command"]', 'sh main.sh');
  expect(button.disabled).toBe(true);
  selectFile(new File(['data'], 'input.txt'));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('.zip');
  expect(button.disabled).toBe(true);
  const file = new File(['data'], 'input.zip');
  selectFile(file);
  editField('[aria-label="Entry command"]', 'sh -c echo');
  expect(button.disabled).toBe(true);
  editField('[aria-label="Entry command"]', '["sh","my script.sh"]');
  expect(button.disabled).toBe(false);

  submit.mockResolvedValueOnce({ job_id: 'zip-job' });
  await act(async () => button.click());
  expect(submit).toHaveBeenCalledExactlyOnceWith({
    image: 'alpine:3', command: ['sh', 'my script.sh'], archive: file, cpu: 1, memory_mb: 512, timeout_s: 300,
  });
  expect(localStorage.getItem('labpool.job-draft.student-a')).toBeNull();
});
