import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useNow } from './useNow';

function Clock() {
  return createElement('output', null, useNow());
}

it('keeps the displayed time stable until the next clock tick', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let time = 10_000;
  const now = vi.spyOn(Date, 'now').mockImplementation(() => time++);
  const container = document.createElement('div');
  const root = createRoot(container);

  try {
    act(() => root.render(createElement(Clock)));
    const initial = Number(container.textContent);
    expect(initial).toBeGreaterThanOrEqual(10_000);

    act(() => root.render(createElement(Clock)));
    act(() => vi.advanceTimersByTime(999));
    expect(Number(container.textContent)).toBe(initial);

    act(() => vi.advanceTimersByTime(1));
    expect(Number(container.textContent)).toBeGreaterThan(initial);
  } finally {
    act(() => root.unmount());
    now.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
