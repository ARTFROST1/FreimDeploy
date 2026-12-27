import { describe, it, expect } from 'vitest';
import type { BackupRun, BackupServerStatus } from '@fd/shared';
import {
  summarizeFreshness,
  summarizeProtection,
  summarizeRunWindow,
  worstBackupTone,
} from '../backup-summary';

/**
 * Сводка вкладки «Состояние» (перестройка страницы бэкапов на две вкладки).
 * Чистая логика без React — тесты панели импортируют только plain-TS.
 */

const HOUR = 3600;
const NOW = new Date('2026-09-02T12:00:00.000Z');

function run(overrides: Partial<BackupRun> = {}): BackupRun {
  return {
    id: 'r1',
    serverId: 'srv1',
    projectId: null,
    scope: 'sites',
    instance: 'sites',
    startedAt: '2026-09-02T02:00:00.000Z',
    finishedAt: '2026-09-02T02:01:00.000Z',
    ok: true,
    exitCode: 0,
    snapshotId: 'abc12345',
    bytesAdded: 1024,
    filesNew: 1,
    filesChanged: 0,
    error: null,
    predeploy: false,
    createdAt: '2026-09-02T02:01:00.000Z',
    ...overrides,
  };
}

function instance(overrides: Record<string, unknown> = {}) {
  return {
    instance: 'sites',
    lastRun: run(),
    lastSuccess: run(),
    ageSeconds: HOUR,
    ...overrides,
  } as BackupServerStatus['instances'][number];
}

function status(overrides: Partial<BackupServerStatus> = {}): BackupServerStatus {
  return { serverId: 'srv1', configured: true, instances: [instance()], ...overrides };
}

describe('summarizeRunWindow', () => {
  it('без прогонов не выдаёт 0 %, а честно говорит «считать нечего»', () => {
    const w = summarizeRunWindow([], { now: NOW });
    expect(w.successRate).toBeNull();
    expect(w.total).toBe(0);
    expect(w.bytesAdded).toBe(0);
  });

  it('считает долю успешных и прирост только по успешным прогонам', () => {
    const w = summarizeRunWindow(
      [
        run({ id: 'a', ok: true, bytesAdded: 100 }),
        run({ id: 'b', ok: true, bytesAdded: 200 }),
        // Провал не добавил в репозиторий ничего, даже если поле не пустое.
        run({ id: 'c', ok: false, bytesAdded: 999 }),
      ],
      { now: NOW },
    );
    expect(w.total).toBe(3);
    expect(w.ok).toBe(2);
    expect(w.successRate).toBeCloseTo(2 / 3);
    expect(w.bytesAdded).toBe(300);
  });

  it('окно ровно `days` бакетов, от старых к новым, нулями за пустые дни', () => {
    const w = summarizeRunWindow([run({ startedAt: '2026-09-01T05:00:00.000Z' })], {
      days: 3,
      now: NOW,
    });
    expect(w.daily.map((d) => d.date)).toEqual(['2026-08-31', '2026-09-01', '2026-09-02']);
    expect(w.daily.map((d) => d.count)).toEqual([0, 1, 0]);
  });

  it('прогоны старше окна не попадают ни в бакеты, ни в долю', () => {
    const w = summarizeRunWindow(
      [run({ id: 'old', startedAt: '2026-08-01T05:00:00.000Z', ok: false })],
      { days: 7, now: NOW },
    );
    expect(w.total).toBe(0);
    expect(w.successRate).toBeNull();
  });

  it('помечает окно неполным, когда выборка упёрлась в лимит и не достала до его начала', () => {
    // 4 прогона, лимит 4, самый старый — сегодня: до начала недели не достали.
    const runs = Array.from({ length: 4 }, (_, i) =>
      run({ id: `r${i}`, startedAt: `2026-09-02T0${i}:00:00.000Z` }),
    );
    expect(summarizeRunWindow(runs, { days: 7, limit: 4, now: NOW }).truncated).toBe(true);
    // Тот же список, но лимит выше — значит выборка не обрезана.
    expect(summarizeRunWindow(runs, { days: 7, limit: 50, now: NOW }).truncated).toBe(false);
  });

  it('не помечает окно неполным, когда выборка достала до его начала', () => {
    const runs = [
      run({ id: 'old', startedAt: '2026-08-20T00:00:00.000Z' }),
      run({ id: 'new', startedAt: '2026-09-02T00:00:00.000Z' }),
    ];
    expect(summarizeRunWindow(runs, { days: 7, limit: 2, now: NOW }).truncated).toBe(false);
  });
});

describe('summarizeProtection', () => {
  it('считает настроенными только те серверы, чей статус уже приехал', () => {
    expect(summarizeProtection([status(), undefined, status({ configured: false })])).toEqual({
      configured: 1,
      total: 3,
    });
  });
});

describe('summarizeFreshness', () => {
  it('берёт ХУДШИЙ слой, а не лучший', () => {
    const s = status({
      instances: [
        instance({ instance: 'platform', ageSeconds: HOUR }),
        instance({ instance: 'sites', ageSeconds: 40 * HOUR }),
      ],
    });
    expect(summarizeFreshness([s]).ageSeconds).toBe(40 * HOUR);
  });

  it('слой без единого успеха не прячется за возрастом соседа', () => {
    const s = status({
      instances: [
        instance({ instance: 'platform', ageSeconds: HOUR }),
        instance({ instance: 'sites', ageSeconds: null, lastSuccess: null }),
      ],
    });
    const f = summarizeFreshness([s]);
    expect(f.neverSucceeded).toBe(true);
    expect(f.ageSeconds).toBeNull();
    expect(f.layers).toBe(2);
  });

  it('ненастроенный сервер в счёт не идёт', () => {
    const f = summarizeFreshness([status({ configured: false }), undefined]);
    expect(f.layers).toBe(0);
    expect(f.ageSeconds).toBeNull();
    expect(f.neverSucceeded).toBe(false);
  });
});

describe('worstBackupTone', () => {
  it('без настроенных серверов — «нет данных», а не «всё хорошо»', () => {
    expect(worstBackupTone([status({ configured: false })])).toBe('none');
    expect(worstBackupTone([])).toBe('none');
  });

  it('один просроченный слой перекрашивает всю сводку', () => {
    const healthy = status({ serverId: 'a' });
    const stale = status({
      serverId: 'b',
      instances: [instance({ ageSeconds: 40 * HOUR })],
    });
    expect(worstBackupTone([healthy])).toBe('ok');
    expect(worstBackupTone([healthy, stale])).toBe('warn');
  });

  it('успех с предупреждением агента не считается здоровьем (BKP-F25)', () => {
    const warned = status({
      instances: [instance({ lastRun: run({ error: 'база НЕ в снимке' }) })],
    });
    expect(worstBackupTone([warned])).toBe('warn');
  });
});
