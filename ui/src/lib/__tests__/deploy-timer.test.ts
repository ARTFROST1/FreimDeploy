import { describe, it, expect } from 'vitest';
import { deployElapsedMs, firstServerTimestamp, latestServerTimestamp } from '../deploy-timer';

const START = '2026-08-28T12:00:00.000Z';

describe('deployElapsedMs', () => {
  it('без метки старта считать нечего', () => {
    expect(deployElapsedMs(null, null, 0)).toBeNull();
    expect(deployElapsedMs(undefined, null, 0)).toBeNull();
    expect(deployElapsedMs('не дата', null, 0)).toBeNull();
  });

  it('без якоря падает на часы браузера — прежнее поведение', () => {
    const clientNow = Date.parse(START) + 5_000;
    expect(deployElapsedMs(START, null, clientNow)).toBe(5_000);
  });

  /**
   * Тот самый баг: часы control-plane отставали на 109 с, и таймер открывался
   * сразу с «1m 49s», а по завершении схлопывался до честной `durationMs`.
   */
  it('якорь снимает расхождение часов браузера и сервера', () => {
    const serverIso = '2026-08-28T12:00:10.000Z'; // на сервере прошло 10 с
    // Часы браузера ушли вперёд на 109 с относительно сервера.
    const clientAtArrival = Date.parse(serverIso) + 109_000;
    const clientNow = clientAtArrival + 2_000;

    expect(deployElapsedMs(START, { serverIso, clientMs: clientAtArrival }, clientNow)).toBe(
      12_000,
    );
  });

  it('ответ не зависит от того, насколько врут часы браузера', () => {
    const serverIso = '2026-08-28T12:00:10.000Z';
    const answers = [-3_600_000, 0, 109_000, 1_620_000].map((skew) => {
      const clientAtArrival = Date.parse(serverIso) + skew;
      return deployElapsedMs(
        START,
        { serverIso, clientMs: clientAtArrival },
        clientAtArrival + 2_000,
      );
    });
    expect(new Set(answers)).toEqual(new Set([12_000]));
  });

  it('битый якорь не хуже отсутствующего', () => {
    const clientNow = Date.parse(START) + 5_000;
    expect(deployElapsedMs(START, { serverIso: 'не дата', clientMs: clientNow }, clientNow)).toBe(
      5_000,
    );
  });

  it('никогда не уходит в минус', () => {
    const serverIso = '2026-08-28T11:59:50.000Z'; // событие ДО старта
    expect(deployElapsedMs(START, { serverIso, clientMs: 0 }, 0)).toBe(0);
  });
});

describe('latestServerTimestamp', () => {
  it('берёт метку последнего события с ней', () => {
    expect(
      latestServerTimestamp([
        { type: 'log', timestamp: '2026-08-28T12:00:01.000Z' },
        { type: 'log', timestamp: '2026-08-28T12:00:02.000Z' },
        { type: 'step' },
      ]),
    ).toBe('2026-08-28T12:00:02.000Z');
  });

  it('пустой поток — якоря нет', () => {
    expect(latestServerTimestamp([])).toBeNull();
    expect(latestServerTimestamp([{ type: 'log' }])).toBeNull();
  });
});

describe('firstServerTimestamp', () => {
  it('берёт метку первого события с ней', () => {
    expect(
      firstServerTimestamp([
        { type: 'step' },
        { type: 'log', timestamp: '2026-08-28T12:00:01.000Z' },
        { type: 'log', timestamp: '2026-08-28T12:00:02.000Z' },
      ]),
    ).toBe('2026-08-28T12:00:01.000Z');
  });

  it('пустой поток — точки отсчёта нет', () => {
    expect(firstServerTimestamp([])).toBeNull();
  });
});
