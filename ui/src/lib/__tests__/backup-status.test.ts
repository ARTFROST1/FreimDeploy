import { describe, it, expect } from 'vitest';
import type { BackupInstanceStatus, BackupRun, BackupServerStatus } from '@fd/shared';
import {
  BACKUP_MISSING_THRESHOLD_HOURS,
  formatBackupAge,
  formatBytes,
  instanceTone,
  serverBackupTone,
  serverBackupWorstAge,
  describeBackupAlert,
  layerName,
  BACKUP_TONE_STATUS,
} from '../backup-status';

/**
 * Stage 7, task 1 (docs/superpowers/plans/2026-08-16-backups-stage7-ui.md).
 * Pure presentation logic only — no React, no .tsx imports (repo convention:
 * ui tests exercise ui/src/lib and ui/src/api plain-TS modules).
 */

const HOUR = 3600;

function run(overrides: Partial<BackupRun> = {}): BackupRun {
  return {
    id: 'r1',
    serverId: 'srv1',
    projectId: null,
    scope: 'platform',
    instance: 'platform',
    startedAt: '2026-08-16T00:00:00.000Z',
    finishedAt: '2026-08-16T00:01:00.000Z',
    ok: true,
    exitCode: 0,
    snapshotId: 'abcdef12',
    bytesAdded: 1000,
    filesNew: 1,
    filesChanged: 0,
    error: null,
    predeploy: false,
    createdAt: '2026-08-16T00:00:00.000Z',
    ...overrides,
  };
}

function instance(overrides: Partial<BackupInstanceStatus> = {}): BackupInstanceStatus {
  return { instance: 'platform', lastRun: run(), lastSuccess: run(), ageSeconds: 60, ...overrides };
}

describe('formatBackupAge', () => {
  it('null → «ни разу»', () => {
    expect(formatBackupAge(null)).toBe('ни разу');
  });

  it('under 90 seconds → «только что»', () => {
    expect(formatBackupAge(30)).toBe('только что');
    expect(formatBackupAge(89)).toBe('только что');
  });

  it('minutes under an hour', () => {
    expect(formatBackupAge(5 * 60)).toBe('5 мин назад');
  });

  it('hours under a day', () => {
    expect(formatBackupAge(3 * HOUR)).toBe('3 ч назад');
  });

  it('days from 24h on', () => {
    expect(formatBackupAge(2 * 24 * HOUR)).toBe('2 дн назад');
  });
});

describe('formatBytes', () => {
  it('null → em dash', () => {
    expect(formatBytes(null)).toBe('—');
  });

  it('scales through B / KB / MB / GB', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB');
    expect(formatBytes(5 * 1024 * 1024 * 1024)).toBe('5.0 GB');
  });
});

describe('instanceTone', () => {
  it('never ran at all → none', () => {
    expect(instanceTone(instance({ lastRun: null, lastSuccess: null, ageSeconds: null }))).toBe(
      'none',
    );
  });

  it('ran but never succeeded → bad', () => {
    expect(
      instanceTone(instance({ lastRun: run({ ok: false }), lastSuccess: null, ageSeconds: null })),
    ).toBe('bad');
  });

  it('fresh success → ok; exactly at the threshold is still ok (server uses strict >)', () => {
    expect(instanceTone(instance({ ageSeconds: 60 }))).toBe('ok');
    expect(instanceTone(instance({ ageSeconds: BACKUP_MISSING_THRESHOLD_HOURS * HOUR - 1 }))).toBe(
      'ok',
    );
    expect(instanceTone(instance({ ageSeconds: BACKUP_MISSING_THRESHOLD_HOURS * HOUR }))).toBe(
      'ok',
    );
  });

  it('past the 26h threshold → warn (panel itself is alerting by then)', () => {
    expect(instanceTone(instance({ ageSeconds: BACKUP_MISSING_THRESHOLD_HOURS * HOUR + 1 }))).toBe(
      'warn',
    );
  });

  it('last run failed while an older success exists → warn', () => {
    expect(instanceTone(instance({ lastRun: run({ ok: false }), ageSeconds: 60 }))).toBe('warn');
  });

  /**
   * BKP-F25 — успешный прогон С ТЕКСТОМ рисовался зелёным.
   *
   * Оркестратор кладёт предупреждения агента в `error` даже при ok=true
   * намеренно («снимок есть, но с ним не так»), а точка это игнорировала.
   * На стенде из-за этого три недели ежедневное «база НЕ в снимке»
   * выглядело здоровьем.
   */
  it('успех с предупреждением → warn, а не ok (BKP-F25)', () => {
    const withWarning = instance({
      lastRun: run({
        ok: true,
        error: 'fd-db --dump instaslider failed — this database is NOT in the snapshot',
      }),
      ageSeconds: 60,
    });
    expect(instanceTone(withWarning)).toBe('warn');
  });

  it('пустая строка в error не считается предупреждением', () => {
    // Иначе любая нормализация «null → ''» в слое API перекрасила бы весь
    // парк в жёлтый и обесценила бы сигнал.
    expect(instanceTone(instance({ lastRun: run({ ok: true, error: '' }), ageSeconds: 60 }))).toBe(
      'ok',
    );
  });
});

describe('serverBackupTone', () => {
  function status(configured: boolean, instances: BackupInstanceStatus[]): BackupServerStatus {
    return { serverId: 'srv1', configured, instances };
  }

  it('not configured → none regardless of instances', () => {
    expect(serverBackupTone(status(false, [instance()]))).toBe('none');
  });

  it('configured with no instances yet → none', () => {
    expect(serverBackupTone(status(true, []))).toBe('none');
  });

  it('takes the worst tone across instances', () => {
    const healthy = instance();
    const late = instance({
      instance: 'sites',
      ageSeconds: BACKUP_MISSING_THRESHOLD_HOURS * HOUR + 1,
    });
    expect(serverBackupTone(status(true, [healthy, late]))).toBe('warn');

    const neverSucceeded = instance({
      instance: 'sites',
      lastRun: run({ ok: false }),
      lastSuccess: null,
      ageSeconds: null,
    });
    expect(serverBackupTone(status(true, [late, neverSucceeded]))).toBe('bad');
  });
});

describe('serverBackupWorstAge', () => {
  function status(configured: boolean, instances: BackupInstanceStatus[]): BackupServerStatus {
    return { serverId: 'srv1', configured, instances };
  }

  it('not configured (no instances) → null', () => {
    expect(serverBackupWorstAge(status(false, []))).toBeNull();
  });

  it('configured but instances empty → null', () => {
    expect(serverBackupWorstAge(status(true, []))).toBeNull();
  });

  it('one layer never succeeded (ageSeconds null) → null, even with a healthy sibling', () => {
    const healthy = instance({ ageSeconds: 60 });
    const neverSucceeded = instance({
      instance: 'sites',
      lastRun: run({ ok: false }),
      lastSuccess: null,
      ageSeconds: null,
    });
    expect(serverBackupWorstAge(status(true, [healthy, neverSucceeded]))).toBeNull();
  });

  it('two layers → the OLDER (worse) age drives the result, not the fresher one', () => {
    const fresh = instance({ ageSeconds: 60 });
    const stale = instance({ instance: 'sites', ageSeconds: 5 * HOUR });
    expect(serverBackupWorstAge(status(true, [fresh, stale]))).toBe(5 * HOUR);
    // Порядок инстансов не должен влиять на результат.
    expect(serverBackupWorstAge(status(true, [stale, fresh]))).toBe(5 * HOUR);
  });
});

describe('describeBackupAlert', () => {
  it('backup_missing names the server, the LAYER and the hour count', () => {
    const text = describeBackupAlert({
      kind: 'backup_missing',
      serverId: 'srv1',
      instance: 'sites',
      hoursSince: 30.4,
    });
    expect(text).toContain('srv1');
    expect(text).toContain('слой сайтов');
    expect(text).toContain('30');
  });

  it('metrics_absent names the server and the layer', () => {
    const text = describeBackupAlert({
      kind: 'metrics_absent',
      serverId: 'srv2',
      instance: 'platform',
    });
    expect(text).toContain('srv2');
    expect(text).toContain('слой панели');
  });

  it('restore_drill_stale names the server and the day count', () => {
    const text = describeBackupAlert({
      kind: 'restore_drill_stale',
      serverId: 'srv3',
      instance: 'sites',
      daysSince: 15.7,
    });
    expect(text).toContain('srv3');
    expect(text).toContain('16');
  });

  it('backup_shrank names the server and the percentage', () => {
    const text = describeBackupAlert({
      kind: 'backup_shrank',
      serverId: 'srv4',
      instance: 'sites',
      ratio: 0.62,
    });
    expect(text).toContain('srv4');
    expect(text).toContain('62');
  });
});

describe('layerName — один словарь слоёв на всю страницу', () => {
  it('переводит оба известных слоя', () => {
    expect(layerName('platform')).toBe('панель');
    expect(layerName('sites')).toBe('сайты');
  });

  it('неизвестный слой отдаёт как есть, а не выдаёт за «сайты»', () => {
    // BackupRun.instance по типу — строка: слой мог приехать из будущей
    // версии агента, и молча подписать его знакомым словом было бы враньём.
    expect(layerName('portal')).toBe('portal');
  });

  it('алерты продолжают говорить «слой панели» / «слой сайтов»', () => {
    // Текст алерта уходит в вебхук владельцу — этот словарь общий с ним.
    expect(
      describeBackupAlert({
        kind: 'backup_missing',
        serverId: 'srv1',
        instance: 'platform',
        hoursSince: 30,
      }),
    ).toContain('слой панели');
    expect(
      describeBackupAlert({
        kind: 'backup_missing',
        serverId: 'srv1',
        instance: 'sites',
        hoursSince: 30,
      }),
    ).toContain('слой сайтов');
  });
});

describe('BACKUP_TONE_STATUS', () => {
  it('каждый тон отображается в статус общей системы значков', () => {
    // Ключи `status-glyph.ts`: неизвестный статус там молча становится
    // нейтральным кольцом, поэтому опечатка здесь не упала бы в рантайме —
    // «ошибка» просто нарисовалась бы «простоем».
    expect(BACKUP_TONE_STATUS).toEqual({
      ok: 'success',
      warn: 'warning',
      bad: 'failed',
      none: 'idle',
    });
  });
});
