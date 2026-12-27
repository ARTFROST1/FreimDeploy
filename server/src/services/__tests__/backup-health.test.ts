import { describe, it, expect } from 'vitest';
import {
  evaluateBackupHealth,
  BACKUP_MISSING_HOURS,
  RESTORE_DRILL_STALE_DAYS,
  BACKUP_SHRINK_RATIO,
  type BackupHealthServerInput,
} from '../backup-health.js';

const NOW = new Date('2026-08-15T12:00:00Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** A fully healthy server LAYER: recent success, recent drill, stable size. */
function healthyServer(overrides: Partial<BackupHealthServerInput> = {}): BackupHealthServerInput {
  return {
    serverId: 'srv1',
    instance: 'sites',
    lastSuccessAt: new Date(NOW.getTime() - 2 * HOUR).toISOString(),
    lastRunSizeBytes: 1000,
    avgSizeBytes14d: 1000,
    lastDrillSuccessAt: new Date(NOW.getTime() - 1 * DAY).toISOString(),
    hasAnyRun: true,
    ...overrides,
  };
}

describe('evaluateBackupHealth — слои независимы (аудит слоёв 2026-08-17)', () => {
  /**
   * Сценарий-воскрешение BKP-F2 на уровне алертинга: слой sites мёртв, слой
   * platform зелёный. Пока вход был «на сервер», свежий успех platform держал
   * lastSuccess свежим — deadman пингуется, «Все бэкапы здоровы», клиентские
   * данные не бэкапятся месяцами. Теперь каждый слой оценивается сам.
   */
  it('мёртвый слой sites даёт алерт, даже когда platform свежезелёный', () => {
    const alerts = evaluateBackupHealth({
      now: NOW,
      servers: [
        healthyServer({ instance: 'platform' }),
        healthyServer({
          instance: 'sites',
          lastSuccessAt: new Date(NOW.getTime() - 30 * DAY).toISOString(),
        }),
      ],
    });
    expect(alerts).toContainEqual(
      expect.objectContaining({ kind: 'backup_missing', serverId: 'srv1', instance: 'sites' }),
    );
    // И ровно один: слой platform здоров и молчит.
    expect(alerts.filter((a) => a.kind === 'backup_missing')).toHaveLength(1);
  });

  it('слой, чья серия так и не появилась, даёт metrics_absent — второй слой его не прикрывает', () => {
    const alerts = evaluateBackupHealth({
      now: NOW,
      servers: [
        healthyServer({ instance: 'platform' }),
        healthyServer({ instance: 'sites', hasAnyRun: false }),
      ],
    });
    expect(alerts).toContainEqual(
      expect.objectContaining({ kind: 'metrics_absent', serverId: 'srv1', instance: 'sites' }),
    );
  });
});

describe('evaluateBackupHealth — healthy baseline', () => {
  it('returns no alerts for a fully healthy server', () => {
    expect(evaluateBackupHealth({ now: NOW, servers: [healthyServer()] })).toEqual([]);
  });
});

describe('evaluateBackupHealth — backup_missing', () => {
  it('does not alert exactly at the threshold (26h)', () => {
    const server = healthyServer({
      lastSuccessAt: new Date(NOW.getTime() - BACKUP_MISSING_HOURS * HOUR).toISOString(),
    });
    expect(evaluateBackupHealth({ now: NOW, servers: [server] })).toEqual([]);
  });

  it('alerts just past the threshold', () => {
    const server = healthyServer({
      lastSuccessAt: new Date(NOW.getTime() - (BACKUP_MISSING_HOURS * HOUR + 1)).toISOString(),
    });
    const alerts = evaluateBackupHealth({ now: NOW, servers: [server] });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'backup_missing', serverId: 'srv1' });
    if (alerts[0]!.kind === 'backup_missing') {
      expect(alerts[0]!.hoursSince).toBeGreaterThan(BACKUP_MISSING_HOURS);
    }
  });

  it('alerts when every run so far has failed (hasAnyRun true, lastSuccessAt null)', () => {
    // Edge case not spelled out verbatim in the spec: a series exists (so
    // metrics_absent must NOT fire) but has never once succeeded. Treated as
    // "infinitely stale" rather than silently healthy.
    const server = healthyServer({ lastSuccessAt: null, hasAnyRun: true });
    const alerts = evaluateBackupHealth({ now: NOW, servers: [server] });
    expect(alerts).toContainEqual(
      expect.objectContaining({ kind: 'backup_missing', serverId: 'srv1' }),
    );
    expect(alerts).not.toContainEqual(expect.objectContaining({ kind: 'metrics_absent' }));
  });
});

describe('evaluateBackupHealth — metrics_absent', () => {
  it('alerts when a configured server has no run series at all', () => {
    const server = healthyServer({
      hasAnyRun: false,
      lastSuccessAt: null,
      lastRunSizeBytes: null,
      avgSizeBytes14d: null,
    });
    const alerts = evaluateBackupHealth({ now: NOW, servers: [server] });
    expect(alerts).toContainEqual({ kind: 'metrics_absent', serverId: 'srv1', instance: 'sites' });
  });

  it('does not also emit backup_missing for the same server', () => {
    const server = healthyServer({ hasAnyRun: false, lastSuccessAt: null });
    const alerts = evaluateBackupHealth({ now: NOW, servers: [server] });
    expect(alerts.filter((a) => a.serverId === 'srv1')).toHaveLength(1);
  });

  it('suppresses restore_drill_stale and backup_shrank too — one alert per unobserved server', () => {
    // Even with an otherwise-stale drill and a shrunk size on the input,
    // hasAnyRun===false means NONE of that data is trustworthy — it's noise
    // once the root cause (nothing is being observed) already has its own
    // alert.
    const server = healthyServer({
      hasAnyRun: false,
      lastSuccessAt: null,
      lastDrillSuccessAt: null,
      lastRunSizeBytes: 10,
      avgSizeBytes14d: 1000,
    });
    const alerts = evaluateBackupHealth({ now: NOW, servers: [server] });
    expect(alerts).toEqual([{ kind: 'metrics_absent', serverId: 'srv1', instance: 'sites' }]);
  });
});

describe('evaluateBackupHealth — restore_drill_stale', () => {
  it('does not alert exactly at the threshold (14d)', () => {
    const server = healthyServer({
      lastDrillSuccessAt: new Date(NOW.getTime() - RESTORE_DRILL_STALE_DAYS * DAY).toISOString(),
    });
    expect(evaluateBackupHealth({ now: NOW, servers: [server] })).toEqual([]);
  });

  it('alerts just past the threshold', () => {
    const server = healthyServer({
      lastDrillSuccessAt: new Date(
        NOW.getTime() - (RESTORE_DRILL_STALE_DAYS * DAY + 1),
      ).toISOString(),
    });
    const alerts = evaluateBackupHealth({ now: NOW, servers: [server] });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'restore_drill_stale', serverId: 'srv1' });
    if (alerts[0]!.kind === 'restore_drill_stale') {
      expect(alerts[0]!.daysSince).toBeGreaterThan(RESTORE_DRILL_STALE_DAYS);
    }
  });

  it('null lastDrillSuccessAt (проверки не было НИ РАЗУ) — тревога с возрастом null, а не выдуманным числом', () => {
    const server = healthyServer({ lastDrillSuccessAt: null });
    const alerts = evaluateBackupHealth({ now: NOW, servers: [server] });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'restore_drill_stale', serverId: 'srv1' });
    if (alerts[0]!.kind === 'restore_drill_stale') {
      // Раньше здесь считался возраст от НАЧАЛА ЭПОХИ, и тест закреплял это
      // как правильное: «конечное число, заведомо больше порога». Живая
      // проверка оповещений 2026-08-21 показала, во что это превращается в
      // канале владельца — «восстановимость не подтверждалась 20686 дн».
      // Честная модель: возраста нет. JSON-безопасность, ради которой тест
      // и писался, сохранена — null сериализуется, Infinity/NaN нет.
      expect(alerts[0]!.daysSince).toBeNull();
      expect(JSON.parse(JSON.stringify(alerts[0]))).toMatchObject({ daysSince: null });
    }
  });

  it('lastSuccessAt=null (ни одного успешного бэкапа) — backup_missing с hoursSince null', () => {
    // Самый частый живой случай: провижининг прошёл, прогоны идут, но все
    // падают. Тревога обязана прозвучать, но без «не приходил 496480 ч».
    const server = healthyServer({ hasAnyRun: true, lastSuccessAt: null });
    const alerts = evaluateBackupHealth({ now: NOW, servers: [server] });
    const missing = alerts.find((a) => a.kind === 'backup_missing');
    expect(missing).toBeDefined();
    if (missing?.kind === 'backup_missing') expect(missing.hoursSince).toBeNull();
  });
});

describe('evaluateBackupHealth — backup_shrank', () => {
  it('does not alert exactly at the ratio threshold (0.8)', () => {
    const server = healthyServer({
      lastRunSizeBytes: 800,
      avgSizeBytes14d: 1000, // 800/1000 = 0.8 exactly
    });
    expect(evaluateBackupHealth({ now: NOW, servers: [server] })).toEqual([]);
  });

  it('alerts just below the ratio threshold', () => {
    const server = healthyServer({
      lastRunSizeBytes: 799,
      avgSizeBytes14d: 1000,
    });
    const alerts = evaluateBackupHealth({ now: NOW, servers: [server] });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'backup_shrank', serverId: 'srv1' });
    if (alerts[0]!.kind === 'backup_shrank') {
      expect(alerts[0]!.ratio).toBeLessThan(BACKUP_SHRINK_RATIO);
    }
  });

  it('growth never alerts (asymmetric threshold)', () => {
    const server = healthyServer({
      lastRunSizeBytes: 5000,
      avgSizeBytes14d: 1000, // 5x growth
    });
    expect(evaluateBackupHealth({ now: NOW, servers: [server] })).toEqual([]);
  });

  it('does not compute a ratio when there is no size history yet', () => {
    const server = healthyServer({ lastRunSizeBytes: 100, avgSizeBytes14d: null });
    expect(evaluateBackupHealth({ now: NOW, servers: [server] })).toEqual([]);
  });
});

describe('evaluateBackupHealth — multiple servers evaluated independently', () => {
  it('one broken server does not contaminate a healthy one', () => {
    const broken = healthyServer({
      serverId: 'broken',
      hasAnyRun: false,
      lastSuccessAt: null,
      lastRunSizeBytes: null,
      avgSizeBytes14d: null,
    });
    const healthy = healthyServer({ serverId: 'ok' });

    const alerts = evaluateBackupHealth({ now: NOW, servers: [broken, healthy] });
    expect(alerts).toEqual([{ kind: 'metrics_absent', serverId: 'broken', instance: 'sites' }]);
  });

  it('accumulates alerts across several servers with different problems', () => {
    const missing = healthyServer({
      serverId: 'missing',
      lastSuccessAt: new Date(NOW.getTime() - 30 * HOUR).toISOString(),
    });
    const stale = healthyServer({
      serverId: 'stale',
      lastDrillSuccessAt: new Date(NOW.getTime() - 20 * DAY).toISOString(),
    });
    const shrunk = healthyServer({
      serverId: 'shrunk',
      lastRunSizeBytes: 100,
      avgSizeBytes14d: 1000,
    });
    const ok = healthyServer({ serverId: 'ok' });

    const alerts = evaluateBackupHealth({ now: NOW, servers: [missing, stale, shrunk, ok] });
    const kindsByServer = new Map(alerts.map((a) => [a.serverId, a.kind]));
    expect(kindsByServer.get('missing')).toBe('backup_missing');
    expect(kindsByServer.get('stale')).toBe('restore_drill_stale');
    expect(kindsByServer.get('shrunk')).toBe('backup_shrank');
    expect(kindsByServer.has('ok')).toBe(false);
    expect(alerts).toHaveLength(3);
  });
});
