import { describe, expect, it } from 'vitest';

import type { SelfUpdateBlockedReason, SelfUpdateRun, SelfUpdateStatus } from '@fd/shared';

import {
  RESTART_CEILING_MS,
  blockedReasonText,
  checkedAgoText,
  formatLastRun,
  isProgressBusy,
  pollIntervalMs,
  progressText,
  updateProgress,
} from '../self-update';

/**
 * Чистая половина карточки «Обновления» (спека 2026-09-07-self-update, §5.1).
 *
 * Импорты только `.ts`: `ui/vitest.config.ts` не поднимает jsdom и берёт
 * `*.test.ts` (инвариант 5 карты docs/map/ui.md) — отрисовать карточку тут
 * нечем, поэтому вся логика состояний живёт в `lib/self-update.ts`, а
 * компонент остаётся разметкой.
 */

const REASONS: SelfUpdateBlockedReason[] = [
  'dev',
  'no_update',
  'unit_missing',
  'running',
  'queue_busy',
];

function status(overrides: Partial<SelfUpdateStatus> = {}): SelfUpdateStatus {
  return {
    currentVersion: '0.19.0',
    latest: { version: '0.20.0', checkedAt: new Date().toISOString() },
    updateAvailable: true,
    unit: 'idle',
    queueBusy: false,
    canStart: true,
    blockedReason: null,
    auto: { enabled: false, windowStartHour: 4, windowEndHour: 5 },
    lastRun: null,
    ...overrides,
  };
}

function run(overrides: Partial<SelfUpdateRun> = {}): SelfUpdateRun {
  return {
    startedAt: '2026-09-06T01:12:00.000Z',
    fromVersion: '0.18.0',
    toVersion: '0.19.0',
    trigger: 'auto',
    result: 'success',
    ...overrides,
  };
}

const NOW = Date.parse('2026-09-07T12:00:00.000Z');

/** `updateProgress` с умолчаниями «часы не тикают, опросы не падают». */
function progressOf(args: {
  status?: SelfUpdateStatus | undefined;
  startedFrom: string | null;
  fetchFailing?: boolean;
  restartingSince?: number | null;
  nowMs?: number;
}) {
  return updateProgress({
    status: args.status,
    startedFrom: args.startedFrom,
    fetchFailing: args.fetchFailing ?? false,
    restartingSince: args.restartingSince ?? null,
    nowMs: args.nowMs ?? NOW,
  });
}

describe('blockedReasonText', () => {
  it('каждая причина имеет текст, null → null', () => {
    for (const reason of REASONS) {
      const text = blockedReasonText(reason);
      expect(text, reason).toBeTruthy();
      expect(text, reason).not.toContain('undefined');
    }
    expect(blockedReasonText(null)).toBeNull();
  });

  it('unit_missing упоминает ручную команду', () => {
    // Команда — литерал в коде и аргумент словарной функции: перевести её
    // вместе с фразой значит выдать нерабочую инструкцию (рамка AGENTS.md).
    expect(blockedReasonText('unit_missing')).toContain('frostdeploy update');
  });

  it('очередь и dev объяснены по-разному — иначе причина бесполезна', () => {
    expect(blockedReasonText('queue_busy')).not.toBe(blockedReasonText('dev'));
  });
});

describe('updateProgress', () => {
  it('до старта — idle, что бы ни лежало в статусе', () => {
    expect(progressOf({ status: undefined, startedFrom: null })).toBe('idle');
    expect(
      progressOf({ status: status({ unit: 'running' }), startedFrom: null, fetchFailing: true }),
    ).toBe('idle');
  });

  it('pending и версия та же → running', () => {
    expect(
      progressOf({
        status: status({ unit: 'running', lastRun: run({ result: 'pending' }) }),
        startedFrom: '0.19.0',
      }),
    ).toBe('running');
  });

  it('запросы падают после старта → restarting, а не ошибка', () => {
    expect(
      progressOf({
        status: status({ lastRun: run({ result: 'pending' }) }),
        startedFrom: '0.19.0',
        fetchFailing: true,
        restartingSince: NOW - 30_000,
      }),
    ).toBe('restarting');
  });

  it('версия сменилась → done', () => {
    expect(
      progressOf({ status: status({ currentVersion: '0.20.0' }), startedFrom: '0.19.0' }),
    ).toBe('done');
  });

  it('done сильнее restarting: панель уже вернулась на новой версии', () => {
    expect(
      progressOf({
        status: status({ currentVersion: '0.20.0' }),
        startedFrom: '0.19.0',
        fetchFailing: true,
        restartingSince: NOW - 10 * 60_000,
      }),
    ).toBe('done');
  });

  it('провалившийся прогон этого запуска → failed', () => {
    expect(
      progressOf({
        status: status({ lastRun: run({ result: 'failed', fromVersion: '0.19.0' }) }),
        startedFrom: '0.19.0',
      }),
    ).toBe('failed');
  });

  it('noop этого запуска → noop, а не вечное «Обновляется…»', () => {
    // CLI ответил «Already on X» и вышел с нулём: версия та же, провала нет.
    // До правки ревью такой прогон навсегда застревал в `running`.
    expect(
      progressOf({
        status: status({ lastRun: run({ result: 'noop', fromVersion: '0.19.0' }) }),
        startedFrom: '0.19.0',
      }),
    ).toBe('noop');
  });

  it('success при неизменной версии читается как done, а не как «идёт»', () => {
    // Так быть не должно, но молчать об этом хуже: сервер объявил прогон
    // законченным, значит крутить спиннер не за чем.
    expect(
      progressOf({
        status: status({ lastRun: run({ result: 'success', fromVersion: '0.19.0' }) }),
        startedFrom: '0.19.0',
      }),
    ).toBe('done');
  });

  it('чужой прогон (другая версия «от») не гасит текущий', () => {
    for (const result of ['failed', 'noop', 'success'] as const) {
      expect(
        progressOf({
          status: status({ lastRun: run({ result, fromVersion: '0.17.0' }) }),
          startedFrom: '0.19.0',
        }),
        result,
      ).toBe('running');
    }
  });

  it('панель не вернулась за три минуты → lost', () => {
    expect(
      progressOf({
        status: status({ lastRun: run({ result: 'pending' }) }),
        startedFrom: '0.19.0',
        fetchFailing: true,
        restartingSince: NOW - RESTART_CEILING_MS - 1,
      }),
    ).toBe('lost');
  });

  it('ровно на потолке ещё ждём — граница не срабатывает раньше времени', () => {
    expect(
      progressOf({
        status: status({ lastRun: run({ result: 'pending' }) }),
        startedFrom: '0.19.0',
        fetchFailing: true,
        restartingSince: NOW - RESTART_CEILING_MS,
      }),
    ).toBe('restarting');
  });

  it('отсчёт не начался — падающий опрос это просто рестарт', () => {
    expect(progressOf({ status: status(), startedFrom: '0.19.0', fetchFailing: true })).toBe(
      'restarting',
    );
  });
});

describe('isProgressBusy', () => {
  it('в полёте — идущий прогон, рестарт и уже готовое (страница уходит на reload)', () => {
    expect(isProgressBusy('running')).toBe(true);
    expect(isProgressBusy('restarting')).toBe(true);
    expect(isProgressBusy('done')).toBe(true);
  });

  it('терминальные исходы возвращают кнопку — иначе вторую попытку не сделать', () => {
    expect(isProgressBusy('idle')).toBe(false);
    expect(isProgressBusy('failed')).toBe(false);
    expect(isProgressBusy('noop')).toBe(false);
    expect(isProgressBusy('lost')).toBe(false);
  });
});

describe('progressText', () => {
  it('у каждого говорящего состояния есть подпись', () => {
    for (const progress of ['running', 'restarting', 'failed', 'noop', 'lost'] as const) {
      expect(progressText(progress, '0.19.0'), progress).toBeTruthy();
    }
  });

  it('noop называет установленную версию, failed — ту, на которую откатились', () => {
    expect(progressText('noop', '0.19.0')).toContain('0.19.0');
    expect(progressText('failed', '0.19.0')).toContain('0.19.0');
  });

  it('lost зовёт на сервер готовой командой', () => {
    expect(progressText('lost', '0.19.0')).toContain('sudo frostdeploy status');
  });

  it('idle и done молчат — за них говорят причина и тост', () => {
    expect(progressText('idle', '0.19.0')).toBeNull();
    expect(progressText('done', '0.19.0')).toBeNull();
  });
});

describe('pollIntervalMs', () => {
  it('часто — только пока прогон идёт', () => {
    expect(pollIntervalMs('running')).toBe(3_000);
    expect(pollIntervalMs('restarting')).toBe(3_000);
  });

  it('провалившийся прогон не долбит сервер до конца сессии', () => {
    // Он уже не изменится сам по себе — минуты хватает.
    expect(pollIntervalMs('failed')).toBe(60_000);
    expect(pollIntervalMs('idle')).toBe(60_000);
    expect(pollIntervalMs('done')).toBe(60_000);
  });
});

describe('formatLastRun', () => {
  it('прогона не было — строки нет', () => {
    expect(formatLastRun(null)).toBeNull();
  });

  it('success с автотриггером — «автоматически»', () => {
    const text = formatLastRun(run());
    expect(text).toContain('автоматически');
    expect(text).toContain('0.18.0');
    expect(text).toContain('0.19.0');
    expect(text).not.toContain('не удалось');
  });

  it('ручной прогон называет того, кто нажал', () => {
    expect(formatLastRun(run({ trigger: 'manual', actor: 'owner' }))).toContain('owner');
  });

  it('ручной прогон без актора не оставляет висящей запятой', () => {
    expect(formatLastRun(run({ trigger: 'manual' }))).not.toMatch(/,\s*$/);
  });

  it('failed — «не удалось»', () => {
    expect(formatLastRun(run({ result: 'failed' }))).toContain('не удалось');
  });
});

describe('checkedAgoText', () => {
  const now = Date.parse('2026-09-07T12:00:00.000Z');

  it('без отметки проверки строки нет', () => {
    expect(checkedAgoText(undefined, now)).toBeNull();
  });

  it('три часа назад — грубый возраст, а не точное время', () => {
    const text = checkedAgoText('2026-09-07T09:00:00.000Z', now);
    expect(text).toContain('3');
    expect(text).toContain('назад');
  });

  it('только что — без цифр часов', () => {
    expect(checkedAgoText('2026-09-07T11:59:00.000Z', now)).toContain('только что');
  });
});
