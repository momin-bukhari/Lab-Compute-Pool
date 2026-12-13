import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_SCRIPT, JOB_TEMPLATES } from '../lib/constants';
import { NewJobPage } from './NewJobPage';

const { submit } = vi.hoisted(() => ({ submit: vi.fn() }));

vi.mock('../api/catalog', () => ({
  useCatalogImagesQuery: () => ({ data: { items: [{ name: 'alpine:3', digest: null }] } }),
}));

vi.mock('../api/jobs', () => ({
  useSubmitJobMutation: () => ({ mutateAsync: submit, isPending: false }),
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  submit.mockReset();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(createElement(MemoryRouter, null, createElement(NewJobPage))));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function chooseTemplate(label: string) {
  const select = container.querySelector<HTMLSelectElement>('#job-template')!;
  act(() => {
    select.value = label;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function editScript(value: string) {
  const editor = container.querySelector<HTMLTextAreaElement>('#script')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, value);
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  });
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
