import { describe, it, expect } from 'vitest';
import { POLL_DELAYS_MS } from '../lib/poll-backoff.js';

// CMS-F4: контракт расписания поллинга — держит и «не дольше прежнего
// горизонта ~2 минуты», и «в разы дешевле прежних 40 запросов».
describe('POLL_DELAYS_MS', () => {
  it('горизонт сопоставим с прежними 120 секундами', () => {
    const total = POLL_DELAYS_MS.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(110_000);
    expect(total).toBeLessThanOrEqual(180_000);
  });

  it('заметно дешевле прежних 40 тиков и не чаще раза в 2 секунды', () => {
    expect(POLL_DELAYS_MS.length).toBeLessThanOrEqual(15);
    for (const d of POLL_DELAYS_MS) expect(d).toBeGreaterThanOrEqual(2_000);
  });

  it('не убывает — бэкофф, а не дребезг', () => {
    for (let i = 1; i < POLL_DELAYS_MS.length; i++) {
      expect(POLL_DELAYS_MS[i]!).toBeGreaterThanOrEqual(POLL_DELAYS_MS[i - 1]!);
    }
  });
});
