import type { BackupAlert, BackupInstanceStatus, BackupServerStatus } from '@fd/shared';

/**
 * Pure presentation logic for the backup status surface (stage 7, task 1 —
 * docs/superpowers/plans/2026-08-16-backups-stage7-ui.md). Kept out of .tsx
 * on purpose: ui tests only import plain-TS modules (repo convention, see
 * ui/src/lib/__tests__).
 */

export type BackupTone = 'ok' | 'warn' | 'bad' | 'none';

/**
 * Mirrors BACKUP_MISSING_HOURS in server/src/services/backup-health.ts — the
 * server is the source of truth; the UI must turn amber exactly when the
 * panel itself starts alerting, and like the server the comparison is STRICT
 * (a value sitting exactly on the threshold is still healthy).
 */
export const BACKUP_MISSING_THRESHOLD_HOURS = 26;

const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_DAY = 24 * SECONDS_PER_HOUR;

/** null → «ни разу»; <90 s → «только что»; then минуты / часы / дни. */
export function formatBackupAge(ageSeconds: number | null): string {
  if (ageSeconds === null) return 'ни разу';
  if (ageSeconds < 90) return 'только что';
  if (ageSeconds < SECONDS_PER_HOUR)
    return `${Math.floor(ageSeconds / SECONDS_PER_MINUTE)} мин назад`;
  if (ageSeconds < SECONDS_PER_DAY) return `${Math.floor(ageSeconds / SECONDS_PER_HOUR)} ч назад`;
  return `${Math.floor(ageSeconds / SECONDS_PER_DAY)} дн назад`;
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/**
 * Tone of a single backup instance:
 * - none — never ran at all;
 * - bad  — ran, but not a single success ever;
 * - warn — success is past the 26h threshold (the panel is already alerting),
 *          or the most recent run failed while an older success exists,
 *          or the run SUCCEEDED but came back with a warning (BKP-F25);
 * - ok   — fresh success, last run fine and complete.
 */
export function instanceTone(inst: BackupInstanceStatus): BackupTone {
  if (inst.lastRun === null) return 'none';
  if (inst.lastSuccess === null) return 'bad';
  if (
    inst.ageSeconds !== null &&
    inst.ageSeconds > BACKUP_MISSING_THRESHOLD_HOURS * SECONDS_PER_HOUR
  ) {
    return 'warn';
  }
  if (!inst.lastRun.ok) return 'warn';
  // ─── Успех с текстом — это не успех (BKP-F25) ────────────────────────────
  //
  // Оркестратор кладёт предупреждения агента в `error` ДАЖЕ при ok=true и
  // делает это намеренно: «снимок есть, но владелец должен видеть, что
  // с ним не так». А точка при этом оставалась зелёной, и три недели
  // ежедневное «база НЕ в снимке» выглядело здоровьем — ровно почерк
  // BKP-F10, где зелёная строка стояла поверх упавшего прогона.
  //
  // Не 'bad': снимок действительно снят, остальное в нём есть. Но и не
  // 'ok' — иначе текст увидит только тот, кто откроет строку и прочитает.
  if (inst.lastRun.error) return 'warn';
  return 'ok';
}

// Worst-wins ranking for serverBackupTone. `none` (an instance that never
// ran on a CONFIGURED server) outranks `ok` — silence is a finding, not
// health — but stays below `warn`/`bad`, which carry concrete evidence.
const TONE_RANK: Record<BackupTone, number> = { ok: 0, none: 1, warn: 2, bad: 3 };

/** Worst tone across a server's instances; `none` when backup is not configured. */
export function serverBackupTone(status: BackupServerStatus): BackupTone {
  if (!status.configured || status.instances.length === 0) return 'none';
  return status.instances
    .map(instanceTone)
    .reduce((worst, tone) => (TONE_RANK[tone] > TONE_RANK[worst] ? tone : worst), 'ok');
}

/**
 * Возраст — от ХУДШЕГО слоя, не от лучшего (аудит слоёв 2026-08-17). Min по
 * слоям давал подпись «последний: только что» от живого platform, когда
 * sites не бэкапился месяц — текст врал ровно тогда, когда цвет уже
 * тревожный. Худший слой согласован с worst-wins самого тона; слой без
 * единого успеха читается как бесконечно старый.
 *
 * Раньше эта формула была байт-в-байт продублирована в `servers.tsx`
 * (BackupSection) и `server-overview.tsx` (BackupHealth) — финальное ревью.
 */
export function serverBackupWorstAge(status: BackupServerStatus): number | null {
  const ages = status.instances.map((i) => i.ageSeconds ?? Number.POSITIVE_INFINITY);
  const worst = ages.length ? Math.max(...ages) : null;
  return worst === null || worst === Number.POSITIVE_INFINITY ? null : worst;
}

/**
 * Слой в человеческих словах — ОДИН словарь на всю страницу. До этого их было
 * два: алерты говорили «слой панели», а строки прогонов печатали сырое
 * `platform`/`sites` прямо из БД, и одно и то же понятие выглядело на экране
 * двумя разными вещами.
 *
 * Принимает `string`, а не `BackupInstanceName`: в `BackupRun.instance` тип
 * именно строка, и неизвестный слой честнее показать как есть, чем молча
 * выдать за «сайты».
 */
export function layerName(instance: string): string {
  if (instance === 'platform') return 'панель';
  if (instance === 'sites') return 'сайты';
  return instance;
}

/**
 * Слой для алерта — «слой панели», «слой сайтов». Форма именно родительная и
 * потому отдельная от `layerName`: по-русски «слой панель» не говорят, а
 * метке колонки, наоборот, нужен именительный падеж. Одним словарём тут не
 * обойтись, и попытка сэкономить ломает ровно тот текст, который уходит
 * владельцу в вебхук.
 *
 * Алерт без слоя невозможен по типу: на одном сервере живут две независимые
 * серии, и «сервер X: бэкап не приходил» не говорил получателю, ЧТО чинить —
 * панель или данные сайтов.
 */
const LAYER_GENITIVE: Record<string, string> = { platform: 'панели', sites: 'сайтов' };

function layerLabel(instance: BackupAlert['instance']): string {
  return `слой ${LAYER_GENITIVE[instance] ?? layerName(instance)}`;
}

/**
 * Тон → строковый статус общей системы значков (`status-glyph.ts`). Нужен,
 * чтобы бэкапы рисовались тем же значком GitHub-идиомы, что деплои и
 * сервисы: силуэт кодирует состояние наравне с цветом (спека редизайна §1.5).
 * `none` («не настроено» / «ни разу») — нейтральное кольцо, не крест: это не
 * сбой, это отсутствие данных.
 */
export const BACKUP_TONE_STATUS: Record<BackupTone, string> = {
  ok: 'success',
  warn: 'warning',
  bad: 'failed',
  none: 'idle',
};

/** Формула статус-бэйджа (спека редизайна §1.5) для тона бэкапа. */
export const BACKUP_TONE_STYLE: Record<BackupTone, string> = {
  ok: 'bg-status-success/12 text-status-success',
  warn: 'bg-status-warning/12 text-status-warning',
  bad: 'bg-status-error/12 text-status-error',
  none: 'bg-muted text-muted-foreground',
};

/** Human-readable RU description of one health alert (kinds: spec §12.3). */
export function describeBackupAlert(alert: BackupAlert): string {
  const where = `Сервер ${alert.serverId}, ${layerLabel(alert.instance)}`;
  switch (alert.kind) {
    case 'backup_missing':
      return alert.hoursSince === null
        ? `${where}: НИ ОДНОГО успешного бэкапа`
        : `${where}: бэкап не приходил ${Math.round(alert.hoursSince)} ч`;
    case 'metrics_absent':
      return `${where}: метрики бэкапов так и не появились — слой выпал из наблюдения`;
    case 'restore_drill_stale':
      return alert.daysSince === null
        ? `${where}: восстановимость НИ РАЗУ не подтверждалась`
        : `${where}: восстановимость не подтверждалась ${Math.round(alert.daysSince)} дн`;
    case 'backup_shrank':
      return `${where}: последний бэкап сжался до ${Math.round(alert.ratio * 100)}% от среднего размера`;
  }
}
