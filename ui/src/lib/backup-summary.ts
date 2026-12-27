/**
 * Сводка страницы бэкапов — чистые агрегаты для ряда тайлов и спарклайнов.
 *
 * Считается ИЗ ТОГО, что страница и так грузит: последние прогоны
 * (`fetchBackupRuns`) и статус каждого сервера (`fetchServerBackupStatus`).
 * Новых эндпоинтов вкладка «Состояние» не заводит.
 *
 * Конвенция репозитория: логика вкладки живёт в plain-TS, не в .tsx — тесты
 * панели импортируют только такие модули (react в CI на этапе тестов не
 * установлен, см. ui/src/lib/__tests__).
 */
import type { BackupRun, BackupServerStatus } from '@fd/shared';
import { instanceTone, type BackupTone } from './backup-status';

const DAY_MS = 24 * 60 * 60 * 1000;

/** UTC-дата бакета, `YYYY-MM-DD` — та же группировка, что у Обзора. */
function utcDateKey(iso: string): string {
  return iso.slice(0, 10);
}

export interface DailyRuns {
  date: string;
  count: number;
  /** Сумма `bytesAdded` успешных прогонов дня; провалы ничего не добавили. */
  bytes: number;
}

export interface RunWindow {
  /** Ширина окна в днях — ровно та, которой подписан тайл. */
  days: number;
  total: number;
  ok: number;
  /** Доля успешных; `null` — в окне не было ни одного прогона. */
  successRate: number | null;
  bytesAdded: number;
  /** По одному бакету на день, от старых к новым, нулями за пустые дни. */
  daily: DailyRuns[];
  /**
   * Список прогонов упёрся в лимит выборки И не достал до начала окна: цифры
   * ниже — по неполному окну. Урок `deploySuccessRate` (dashboard-stats.ts):
   * доля, посчитанная не по тому окну, которым подписана, врёт ровно тогда,
   * когда на неё смотрят. Здесь врать нечем — про обрезку говорим вслух.
   */
  truncated: boolean;
}

/**
 * Прогоны за последние `days` (включая сегодня). Бакет — календарный день по
 * UTC, тот же часовой пояс, что у `startedAt` с сервера: группировка не
 * зависит от таймзоны браузера.
 */
export function summarizeRunWindow(
  runs: BackupRun[] | undefined,
  options: { days?: number; limit?: number; now?: Date } = {},
): RunWindow {
  const { days = 7, limit = 50, now = new Date() } = options;
  const list = runs ?? [];

  const todayMidnight = Date.parse(`${utcDateKey(now.toISOString())}T00:00:00.000Z`);
  const windowStart = todayMidnight - (days - 1) * DAY_MS;

  const daily: DailyRuns[] = [];
  for (let i = days - 1; i >= 0; i--) {
    daily.push({
      date: new Date(todayMidnight - i * DAY_MS).toISOString().slice(0, 10),
      bytes: 0,
      count: 0,
    });
  }
  const byDate = new Map(daily.map((b) => [b.date, b]));

  let total = 0;
  let ok = 0;
  let bytesAdded = 0;
  let oldestSeen = Number.POSITIVE_INFINITY;

  for (const r of list) {
    const at = Date.parse(r.startedAt);
    if (Number.isFinite(at)) oldestSeen = Math.min(oldestSeen, at);
    const bucket = byDate.get(utcDateKey(r.startedAt));
    if (!bucket) continue;
    total += 1;
    bucket.count += 1;
    if (r.ok) {
      ok += 1;
      const added = r.bytesAdded ?? 0;
      bytesAdded += added;
      bucket.bytes += added;
    }
  }

  return {
    days,
    total,
    ok,
    successRate: total === 0 ? null : ok / total,
    bytesAdded,
    daily,
    truncated: list.length >= limit && oldestSeen > windowStart,
  };
}

export interface ProtectionSummary {
  /** Серверов, на которых бэкап-агент когда-либо провиженили. */
  configured: number;
  total: number;
}

/**
 * Сколько серверов вообще под защитой. `undefined` в списке — статус ещё не
 * приехал; такой сервер считается в `total`, но не в `configured`: пока не
 * знаем — не обещаем.
 */
export function summarizeProtection(
  statuses: (BackupServerStatus | undefined)[],
): ProtectionSummary {
  return {
    configured: statuses.filter((s) => s?.configured).length,
    total: statuses.length,
  };
}

export interface FreshnessSummary {
  /**
   * Возраст самого СТАРОГО успешного снимка среди всех слоёв всех настроенных
   * серверов, в секундах. `null` — считать нечего: либо настроенных серверов
   * нет, либо какой-то слой не бэкапился ни разу (тогда `neverSucceeded`).
   */
  ageSeconds: number | null;
  /** Есть настроенный слой без единого успеха — его нечем состарить. */
  neverSucceeded: boolean;
  /** Настроенных слоёв, по которым вообще шёл счёт. */
  layers: number;
}

/**
 * Свежесть — по ХУДШЕМУ слою, не по лучшему (тот же выбор, что у бэйджа на
 * странице серверов, аудит слоёв 2026-08-17). Минимум по слоям показывал
 * «только что» от живого platform, пока sites не бэкапился месяц: подпись
 * врала ровно тогда, когда цвет уже тревожный.
 */
export function summarizeFreshness(statuses: (BackupServerStatus | undefined)[]): FreshnessSummary {
  let worst: number | null = null;
  let neverSucceeded = false;
  let layers = 0;

  for (const status of statuses) {
    if (!status?.configured) continue;
    for (const inst of status.instances) {
      layers += 1;
      if (inst.ageSeconds === null) {
        neverSucceeded = true;
        continue;
      }
      worst = worst === null ? inst.ageSeconds : Math.max(worst, inst.ageSeconds);
    }
  }

  return { ageSeconds: neverSucceeded ? null : worst, neverSucceeded, layers };
}

const TONE_RANK: Record<BackupTone, number> = { ok: 0, none: 1, warn: 2, bad: 3 };

/**
 * Худший тон по всем слоям всех серверов — цвет тайла «Свежесть». Сервер без
 * провижининга в счёт не идёт: «бэкапы не настроены» — это состояние парка
 * (тайл «Под защитой»), а не порча свежести у тех, кто настроен.
 */
export function worstBackupTone(statuses: (BackupServerStatus | undefined)[]): BackupTone {
  let worst: BackupTone = 'ok';
  let seen = false;
  for (const status of statuses) {
    if (!status?.configured) continue;
    for (const inst of status.instances) {
      seen = true;
      const tone = instanceTone(inst);
      if (TONE_RANK[tone] > TONE_RANK[worst]) worst = tone;
    }
  }
  return seen ? worst : 'none';
}
