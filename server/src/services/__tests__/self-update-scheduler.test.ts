/**
 * Планировщик самообновления панели (спека
 * docs/superpowers/specs/2026-09-07-self-update-design.md, §4.4).
 *
 * Проверяется не сам механизм обновления (это `self-update-service.test.ts`),
 * а кадансы вокруг него: суточная проверка релиза не должна ходить в сеть
 * лишний раз, ночное окно 04:00–05:00 не должно стартовать обновление ни
 * раньше, ни позже, тумблер и занятая очередь должны реально останавливать
 * тик, а свежая проверка перед стартом обязана случиться ПОСЛЕ всех отказных
 * веток и ДО самого `systemctl start` — иначе панель обновится на данных
 * суточной давности.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { jobs } from '@fd/db';
import type { DbClient } from '@fd/db';
import { SELF_UPDATE_SETTING_KEYS } from '@fd/shared';
import type { SelfUpdateLatest, SelfUpdateRun } from '@fd/shared';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

import { getSetting, setSetting } from '../settings-service.js';
import {
  CHECK_INTERVAL_MS,
  INITIAL_TICK_DELAY_MS,
  TICK_INTERVAL_MS,
  runSelfUpdateTick,
  scheduleSelfUpdate,
  stopSelfUpdateScheduler,
} from '../self-update-scheduler.js';
import { readLastRun } from '../self-update-service.js';

const NOW = Date.parse('2026-09-07T04:00:00Z');
const NOW_ISO = new Date(NOW).toISOString();
/** Внутри окна 04:00–05:00. */
const IN_WINDOW_HOUR = 4;
/** Далеко за полдень — вне окна при любом сдвиге. */
const OUTSIDE_WINDOW_HOUR = 12;

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

/** Ответ GitHub. `304` обязан быть без тела — иначе `Response` бросит сам. */
function fakeFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  return vi.fn(
    async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(status === 304 ? null : JSON.stringify(body), { status, headers }),
  );
}

const release = (version: string) => ({
  tag_name: `v${version}`,
  assets: [
    { name: `frostdeploy-${version}-linux-x64.tar.gz` },
    { name: `frostdeploy-${version}-linux-x64.tar.gz.sig` },
  ],
});

/**
 * Подменённый `execFile`: ключ карты — префикс склеенного argv. Промах по
 * карте выглядит как отсутствие бинаря (`ENOENT`).
 */
function execFake(map: Record<string, { stdout?: string; code?: number } | Error>) {
  return vi.fn(async (file: string, args: string[]) => {
    const key = [file, ...args].join(' ');
    const hit = Object.entries(map).find(([k]) => key.startsWith(k))?.[1];
    if (!hit) throw Object.assign(new Error(`ENOENT ${key}`), { code: 'ENOENT' });
    if (hit instanceof Error) throw hit;
    if (hit.code)
      throw Object.assign(new Error('exit'), { code: hit.code, stdout: hit.stdout ?? '' });
    return { stdout: hit.stdout ?? '', stderr: '' };
  });
}

const UNIT_IDLE =
  'LoadState=loaded\nActiveState=inactive\nSubState=dead\nResult=success\nExecMainStatus=0\n';
const UNIT_MISSING =
  'LoadState=not-found\nActiveState=inactive\nSubState=dead\nResult=success\nExecMainStatus=0\n';

/** Юнит idle, `sudo fd-systemctl start` — успешный. */
function unitExec(): ReturnType<typeof execFake> {
  return execFake({
    'systemctl show': { stdout: UNIT_IDLE },
    'sudo /usr/local/lib/frostdeploy/fd-systemctl start': { stdout: '' },
  });
}

/** Юнит ни разу не ставили на хосте — нормальное состояние старых хостов. */
function unitMissingExec(): ReturnType<typeof execFake> {
  return execFake({ 'systemctl show': { stdout: UNIT_MISSING } });
}

function seedLatest(db: DbClient, latest: Partial<SelfUpdateLatest>): void {
  setSetting(
    db,
    SELF_UPDATE_SETTING_KEYS.latest,
    JSON.stringify({ version: '0.19.0', checkedAt: NOW_ISO, ...latest }),
  );
}

/** Свежая запись `self_update_latest` — тик обязан пропустить суточную сеть. */
function seedFreshLatest(db: DbClient, version = '0.19.0'): void {
  seedLatest(db, { version, checkedAt: NOW_ISO });
}

function seedLastRun(db: DbClient, run: Partial<SelfUpdateRun>): void {
  setSetting(
    db,
    SELF_UPDATE_SETTING_KEYS.lastRun,
    JSON.stringify({
      startedAt: NOW_ISO,
      fromVersion: '0.18.0',
      toVersion: '0.19.0',
      trigger: 'manual',
      result: 'success',
      ...run,
    }),
  );
}

function seedJob(db: DbClient, status: 'queued' | 'running' | 'success'): void {
  db.insert(jobs).values({ type: 'deploy', payload: '{}', status }).run();
}

function enableAuto(db: DbClient): void {
  setSetting(db, SELF_UPDATE_SETTING_KEYS.autoEnabled, 'true');
}

let db: DbClient;

beforeEach(() => {
  db = makeDb();
});

describe('константы кадансов', () => {
  it('CHECK_INTERVAL_MS — сутки, TICK_INTERVAL_MS — 15 минут, INITIAL_TICK_DELAY_MS — 7 минут', () => {
    expect(CHECK_INTERVAL_MS).toBe(24 * 60 * 60 * 1000);
    expect(TICK_INTERVAL_MS).toBe(15 * 60 * 1000);
    expect(INITIAL_TICK_DELAY_MS).toBe(7 * 60 * 1000);
  });
});

describe('runSelfUpdateTick', () => {
  // Почти каждая ветка тика печатает что-то (смена причины skip, старт
  // обновления) — тесты гоняют все ветки подряд, так что журнал молчит по
  // умолчанию; тесты, которым нужен сам текст строки, читают его из спая.
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // `lastSkipReason` — модульное состояние; без сброса дедупликация одного
    // теста подъедала бы первую строку следующего (тест на неё сам это и
    // проверяет, но не должен зависеть от порядка соседей).
    stopSelfUpdateScheduler();
  });

  it('checkedAt пустой → проверяет релиз', async () => {
    const fetchImpl = fakeFetch(200, release('0.20.0'));

    const outcome = await runSelfUpdateTick(db, { fetchImpl, currentVersion: () => '0.19.0' }, NOW);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(outcome).toBe('checked');
  });

  it('checkedAt свежее 24 ч → не ходит в сеть', async () => {
    seedFreshLatest(db);
    const fetchImpl = fakeFetch(200, release('0.20.0'));

    const outcome = await runSelfUpdateTick(db, { fetchImpl, currentVersion: () => '0.19.0' }, NOW);

    expect(fetchImpl).not.toHaveBeenCalled();
    // Тумблер по умолчанию выключен, суточная проверка не бегала — единственный
    // осмысленный ответ тика: сообщить, почему авто-путь не пошёл дальше.
    expect(outcome).toBe('skipped:auto-disabled');
  });

  it('checkedAt старше 24 ч → снова ходит в сеть', async () => {
    seedLatest(db, { checkedAt: new Date(NOW - 25 * 60 * 60 * 1000).toISOString() });
    const fetchImpl = fakeFetch(200, release('0.20.0'));

    const outcome = await runSelfUpdateTick(db, { fetchImpl, currentVersion: () => '0.19.0' }, NOW);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(outcome).toBe('checked');
  });

  it('checkedAt не парсится → это тоже «данных нет», снова ходит в сеть', async () => {
    seedLatest(db, { checkedAt: 'garbage' });
    const fetchImpl = fakeFetch(200, release('0.20.0'));

    const outcome = await runSelfUpdateTick(db, { fetchImpl, currentVersion: () => '0.19.0' }, NOW);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(outcome).toBe('checked');
  });

  it('тумблер выкл → в окне ничего не запускает', async () => {
    seedFreshLatest(db, '0.10.0'); // версия ниже релиза — было бы что ставить
    const fetchImpl = fakeFetch(200, release('0.20.0'));
    const execFileImpl = unitExec();

    const outcome = await runSelfUpdateTick(
      db,
      { fetchImpl, execFileImpl, currentVersion: () => '0.10.0', localHour: () => IN_WINDOW_HOUR },
      NOW,
    );

    expect(outcome).toBe('skipped:auto-disabled');
    expect(execFileImpl).not.toHaveBeenCalled();
  });

  it('тумблер вкл, час вне окна → skipped:outside-window', async () => {
    enableAuto(db);
    seedFreshLatest(db, '0.10.0');
    const fetchImpl = fakeFetch(200, release('0.20.0'));
    const execFileImpl = unitExec();

    const outcome = await runSelfUpdateTick(
      db,
      {
        fetchImpl,
        execFileImpl,
        currentVersion: () => '0.10.0',
        localHour: () => OUTSIDE_WINDOW_HOUR,
      },
      NOW,
    );

    expect(outcome).toBe('skipped:outside-window');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(execFileImpl).not.toHaveBeenCalled();
  });

  it('в окне, очередь занята → skipped:queue-busy', async () => {
    enableAuto(db);
    seedFreshLatest(db, '0.10.0');
    seedJob(db, 'queued');
    const fetchImpl = fakeFetch(200, release('0.20.0'));
    const execFileImpl = unitExec();

    const outcome = await runSelfUpdateTick(
      db,
      {
        fetchImpl,
        execFileImpl,
        currentVersion: () => '0.10.0',
        localHour: () => IN_WINDOW_HOUR,
      },
      NOW,
    );

    expect(outcome).toBe('skipped:queue-busy');
    // Очередь занята — до свежей проверки перед стартом дело не доходит.
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(execFileImpl).not.toHaveBeenCalled();
  });

  it('в окне, прошлый прогон failed на ту же версию → skipped:failed-before', async () => {
    enableAuto(db);
    seedFreshLatest(db, '0.10.0');
    seedLastRun(db, { result: 'failed', toVersion: '0.20.0' });
    const fetchImpl = fakeFetch(200, release('0.20.0'));
    const execFileImpl = unitExec();

    const outcome = await runSelfUpdateTick(
      db,
      {
        fetchImpl,
        execFileImpl,
        currentVersion: () => '0.10.0',
        localHour: () => IN_WINDOW_HOUR,
      },
      NOW,
    );

    expect(outcome).toBe('skipped:failed-before');
    // Свежая проверка перед стартом уже случилась — версия известна, а старт
    // отменяет именно провал того же релиза.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(execFileImpl).not.toHaveBeenCalled();
  });

  it('в окне и всё чисто → свежая проверка, затем sudo fd-systemctl start', async () => {
    enableAuto(db);
    seedFreshLatest(db, '0.10.0');
    const callOrder: string[] = [];
    const fetchImpl = vi.fn(async (..._args: Parameters<typeof fetch>) => {
      callOrder.push('fetch');
      return new Response(JSON.stringify(release('0.20.0')), { status: 200 });
    });
    const execFileImpl = vi.fn(async (file: string, args: string[]) => {
      const key = [file, ...args].join(' ');
      if (key.startsWith('sudo /usr/local/lib/frostdeploy/fd-systemctl start')) {
        callOrder.push('exec:sudo-start');
      } else callOrder.push('exec:other');
      if (args[0] === 'show') return { stdout: UNIT_IDLE, stderr: '' };
      return { stdout: '', stderr: '' };
    });

    const outcome = await runSelfUpdateTick(
      db,
      {
        fetchImpl,
        execFileImpl,
        currentVersion: () => '0.10.0',
        localHour: () => IN_WINDOW_HOUR,
      },
      NOW,
    );

    expect(outcome).toBe('started');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(callOrder.indexOf('fetch')).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf('exec:sudo-start')).toBeGreaterThan(callOrder.indexOf('fetch'));

    const lastRun = readLastRun(db);
    expect(lastRun?.trigger).toBe('auto');
    expect(lastRun?.toVersion).toBe('0.20.0');
    expect(lastRun?.result).toBe('pending');
  });

  it('в окне, юнит ни разу не ставили → skipped:unit_missing, не ошибка', async () => {
    // Нормальное состояние КАЖДОГО хоста, установленного до появления юнита
    // самообновления: с включённым тумблером иначе это была бы console.error
    // каждые 15 минут в окне, вечно.
    enableAuto(db);
    seedFreshLatest(db, '0.10.0');
    const fetchImpl = fakeFetch(200, release('0.20.0'));
    const execFileImpl = unitMissingExec();

    const outcome = await runSelfUpdateTick(
      db,
      {
        fetchImpl,
        execFileImpl,
        currentVersion: () => '0.10.0',
        localHour: () => IN_WINDOW_HOUR,
      },
      NOW,
    );

    expect(outcome).toBe('skipped:unit_missing');
    expect(errorSpy).not.toHaveBeenCalled();
    expect(execFileImpl.mock.calls.some((c) => c[0] === 'sudo')).toBe(false);

    // Тот же отказ на следующем тике — дедупликация молчит.
    logSpy.mockClear();
    await runSelfUpdateTick(
      db,
      {
        fetchImpl: fakeFetch(200, release('0.20.0')),
        execFileImpl: unitMissingExec(),
        currentVersion: () => '0.10.0',
        localHour: () => IN_WINDOW_HOUR,
      },
      NOW,
    );
    expect(logSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes('unit_missing'))).toBe(
      false,
    );
  });

  it('свежая пре-старт-проверка провалилась → skipped:check-failed, не стартует', async () => {
    enableAuto(db);
    seedFreshLatest(db, '0.10.0');
    const fetchImpl = vi.fn(async () => {
      throw new Error('getaddrinfo ENOTFOUND api.github.com');
    });
    const execFileImpl = unitExec();

    const outcome = await runSelfUpdateTick(
      db,
      {
        fetchImpl,
        execFileImpl,
        currentVersion: () => '0.10.0',
        localHour: () => IN_WINDOW_HOUR,
      },
      NOW,
    );

    expect(outcome).toBe('skipped:check-failed');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(execFileImpl.mock.calls.some((c) => c[0] === 'sudo')).toBe(false);
  });

  it('после свежей проверки версия не новее → не стартует', async () => {
    enableAuto(db);
    // Суточная запись уже видит 0.19.0 как последнюю — свежий пре-старт-запрос
    // тоже вернёт 0.19.0, а текущая версия панели ровно та же.
    seedFreshLatest(db, '0.19.0');
    const fetchImpl = fakeFetch(200, release('0.19.0'));
    const execFileImpl = unitExec();

    const outcome = await runSelfUpdateTick(
      db,
      {
        fetchImpl,
        execFileImpl,
        currentVersion: () => '0.19.0',
        localHour: () => IN_WINDOW_HOUR,
      },
      NOW,
    );

    expect(outcome).toBe('skipped:no-update');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(execFileImpl).not.toHaveBeenCalled();
  });

  it('исключение внутри → тик не бросает', async () => {
    const fetchImpl = vi.fn(() => {
      throw new Error('getaddrinfo ENOTFOUND api.github.com');
    });

    // `checkLatestRelease` сама ловит исключения `fetchImpl` и пишет их в
    // `error` — синхронный бросок наружу тика не долетает, а суточная проверка
    // всё равно засчитывается состоявшейся.
    await expect(
      runSelfUpdateTick(db, { fetchImpl, currentVersion: () => '0.19.0' }, NOW),
    ).resolves.toBe('checked');

    expect(readLastRun(db)).toBeNull();
    const latest = JSON.parse(getSetting(db, SELF_UPDATE_SETTING_KEYS.latest) ?? 'null');
    expect(latest.error).toContain('ENOTFOUND');
  });

  it('исключение из самого шага автообновления → тик не бросает, skipped:error', async () => {
    // Сломанная БД имитирует сбой внутри тика уже на первом же select —
    // ловит его общий try/catch тика, а не локальный try/catch сервиса.
    const brokenDb = {
      select: () => {
        throw new Error('database is closed');
      },
    } as unknown as DbClient;

    await expect(
      runSelfUpdateTick(
        brokenDb,
        { currentVersion: () => '0.10.0', localHour: () => IN_WINDOW_HOUR },
        NOW,
      ),
    ).resolves.toBe('skipped:error');

    expect(errorSpy).toHaveBeenCalled();
  });

  it('логирует смену причины отказа автоматики только один раз подряд', async () => {
    enableAuto(db);
    seedFreshLatest(db, '0.10.0');
    const deps = {
      fetchImpl: fakeFetch(200, release('0.20.0')),
      execFileImpl: unitExec(),
      currentVersion: () => '0.10.0',
      localHour: () => OUTSIDE_WINDOW_HOUR,
    };

    await runSelfUpdateTick(db, deps, NOW);
    await runSelfUpdateTick(db, { ...deps, fetchImpl: fakeFetch(200, release('0.20.0')) }, NOW);

    const outsideWindowLines = logSpy.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .filter((l: string) => l.includes('outside-window'));
    expect(outsideWindowLines).toHaveLength(1);

    // Смена причины — новая строка в журнале.
    seedJob(db, 'queued');
    await runSelfUpdateTick(
      db,
      { ...deps, fetchImpl: fakeFetch(200, release('0.20.0')), localHour: () => IN_WINDOW_HOUR },
      NOW,
    );
    const queueBusyLines = logSpy.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .filter((l: string) => l.includes('queue-busy'));
    expect(queueBusyLines).toHaveLength(1);
  });
});

describe('scheduleSelfUpdate', () => {
  afterEach(() => {
    stopSelfUpdateScheduler();
    vi.useRealTimers();
  });

  it('идемпотентен, unref-ает таймеры; stop снимает', () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(global, 'setInterval');
    const setTimeoutSpy = vi.spyOn(global, 'setTimeout');
    const deps = { fetchImpl: fakeFetch(200, release('0.20.0')), currentVersion: () => 'dev' };

    scheduleSelfUpdate(db, deps);
    scheduleSelfUpdate(db, deps); // второй вызов — no-op, не заводит вторую пару таймеров

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), TICK_INTERVAL_MS);
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), INITIAL_TICK_DELAY_MS);

    const intervalHandle = setIntervalSpy.mock.results[0]!.value as { unref?: unknown };
    const timeoutHandle = setTimeoutSpy.mock.results[0]!.value as { unref?: unknown };
    expect(typeof intervalHandle.unref).toBe('function');
    expect(typeof timeoutHandle.unref).toBe('function');

    stopSelfUpdateScheduler();

    // После stop флаг снят — новый schedule снова заводит таймеры.
    scheduleSelfUpdate(db, deps);
    expect(setIntervalSpy).toHaveBeenCalledTimes(2);
    expect(setTimeoutSpy).toHaveBeenCalledTimes(2);
  });
});
