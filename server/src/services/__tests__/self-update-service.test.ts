/**
 * Самообновление панели — серверная механика (спека
 * docs/superpowers/specs/2026-09-07-self-update-design.md, §4.3).
 *
 * Проверяется не «умеет ли запускать systemctl» (этого тут нет вовсе — и exec,
 * и fetch подменены), а ровно то, что отличает этот сервис от наивной кнопки:
 *
 *   * порядок аргументов `systemctl start` — контракт с sudoers, ошибка в нём
 *     видна только на чужом сервере, где панель уже не починишь;
 *   * `last_run: pending` пишется ДО запуска юнита — юнит убивает вызывающего,
 *     дописать после него некому;
 *   * `pending` разрешается по СМЕНЕ ВЕРСИИ, а не по состоянию юнита: oneshot
 *     без `[Install]` systemd выгружает из памяти вместе с результатом (§7.3);
 *   * проверка релиза никогда не бросает и никогда не теряет прошлую версию —
 *     сеть тут чужая, а карточка обновления обязана рисоваться всегда.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { jobs } from '@fd/db';
import type { DbClient } from '@fd/db';
import { SELF_UPDATE_AUTO_WINDOW, SELF_UPDATE_SETTING_KEYS } from '@fd/shared';
import type { SelfUpdateLatest, SelfUpdateRun } from '@fd/shared';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

import { getSetting, setSetting } from '../settings-service.js';
import {
  SELF_UPDATE_START_ARGV,
  SelfUpdateRefusal,
  checkLatestRelease,
  getSelfUpdateStatus,
  isAutoUpdateEnabled,
  isQueueBusy,
  readLastRun,
  readLatest,
  readUnitJournal,
  readUnitState,
  resetSelfUpdateInflight,
  resolvePendingRun,
  startSelfUpdate,
} from '../self-update-service.js';

const NOW = Date.parse('2026-09-07T10:00:00Z');
const NOW_ISO = new Date(NOW).toISOString();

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

/** Заголовки, с которыми панель пошла в GitHub. */
function sentHeaders(mock: ReturnType<typeof fakeFetch>, call = 0): Record<string, string> {
  return (mock.mock.calls[call]![1]!.headers ?? {}) as Record<string, string>;
}

const release = {
  tag_name: 'v0.20.0',
  assets: [
    { name: 'frostdeploy-0.20.0-linux-x64.tar.gz' },
    { name: 'frostdeploy-0.20.0-linux-x64.tar.gz.sig' },
  ],
};

/**
 * Подменённый `execFile`: ключ карты — префикс склеенного argv. Промах по
 * карте выглядит как отсутствие бинаря (`ENOENT`) — ровно то, что видит
 * панель на macOS разработчика.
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
const UNIT_RUNNING = UNIT_IDLE.replace('ActiveState=inactive', 'ActiveState=activating').replace(
  'SubState=dead',
  'SubState=start',
);
const UNIT_FAILED = UNIT_IDLE.replace('ActiveState=inactive', 'ActiveState=failed')
  .replace('Result=success', 'Result=exit-code')
  .replace('ExecMainStatus=0', 'ExecMainStatus=1');
const UNIT_MISSING =
  'LoadState=not-found\nActiveState=inactive\nSubState=dead\nResult=success\nExecMainStatus=0\n';

/** Юнит в состоянии `state`, `sudo fd-systemctl start` — успешный. */
function unitExec(state: string) {
  return execFake({
    'systemctl show': { stdout: state },
    'sudo /usr/local/lib/frostdeploy/fd-systemctl start': { stdout: '' },
  });
}

function seedLatest(db: DbClient, latest: Partial<SelfUpdateLatest>): void {
  setSetting(
    db,
    SELF_UPDATE_SETTING_KEYS.latest,
    JSON.stringify({ version: '0.20.0', checkedAt: NOW_ISO, ...latest }),
  );
}

function seedLastRun(db: DbClient, run: Partial<SelfUpdateRun>): void {
  setSetting(
    db,
    SELF_UPDATE_SETTING_KEYS.lastRun,
    JSON.stringify({
      startedAt: NOW_ISO,
      fromVersion: '0.19.0',
      toVersion: '0.20.0',
      trigger: 'manual',
      result: 'pending',
      ...run,
    }),
  );
}

/** Подменённая отправка уведомления — типизирована, чтобы аргументы проверялись. */
function notifySpy() {
  return vi.fn(async (_db: DbClient, _run: SelfUpdateRun) => {});
}

function seedJob(db: DbClient, status: 'queued' | 'running' | 'success'): void {
  db.insert(jobs).values({ type: 'deploy', payload: '{}', status }).run();
}

let db: DbClient;

beforeEach(() => {
  db = makeDb();
  delete process.env.FD_DIST_TOKEN;
  // In-flight-guard `resolvePendingRun` — модульная переменная: недорезолвленный
  // промис прошлого теста иначе достался бы следующему вместе с чужой БД.
  resetSelfUpdateInflight();
});

describe('checkLatestRelease', () => {
  it('200 → версия из тега, etag сохранён, запрос без токена не несёт Authorization', async () => {
    const fetchImpl = fakeFetch(200, release, { etag: '"abc"' });

    const latest = await checkLatestRelease(db, { fetchImpl, now: () => NOW });

    expect(latest.version).toBe('0.20.0');
    expect(latest.tag).toBe('v0.20.0');
    expect(latest.etag).toBe('"abc"');
    expect(latest.error).toBeUndefined();
    expect(latest.checkedAt).toBe(NOW_ISO);

    expect(Object.keys(sentHeaders(fetchImpl)).map((k) => k.toLowerCase())).not.toContain(
      'authorization',
    );

    // Пережило запись в settings — следующий процесс панели прочитает то же.
    expect(readLatest(db)).toMatchObject({ version: '0.20.0', etag: '"abc"' });
  });

  it('304 → версия прежняя, checkedAt обновлён, If-None-Match отправлен', async () => {
    seedLatest(db, { version: '0.20.0', tag: 'v0.20.0', etag: '"abc"', error: 'старая ошибка' });
    const fetchImpl = fakeFetch(304, null);

    const latest = await checkLatestRelease(db, {
      fetchImpl,
      now: () => NOW + 60_000,
    });

    expect(latest.version).toBe('0.20.0');
    expect(latest.etag).toBe('"abc"');
    expect(latest.error).toBeUndefined();
    expect(latest.checkedAt).toBe(new Date(NOW + 60_000).toISOString());

    expect(sentHeaders(fetchImpl)['If-None-Match']).toBe('"abc"');
    // Снятая ошибка и новый checkedAt обязаны пережить запись в settings.
    expect(readLatest(db)).toMatchObject({ version: '0.20.0', etag: '"abc"' });
    expect(readLatest(db)?.error).toBeUndefined();
  });

  it('тег не по форме → error, version не меняется', async () => {
    seedLatest(db, { version: '0.19.0' });
    const fetchImpl = fakeFetch(200, { ...release, tag_name: 'latest' });

    const latest = await checkLatestRelease(db, { fetchImpl, now: () => NOW });

    expect(latest.version).toBe('0.19.0');
    expect(latest.error).toContain('latest');
    expect(readLatest(db)?.version).toBe('0.19.0');
  });

  it('релиз без .sig → error, version не меняется', async () => {
    seedLatest(db, { version: '0.19.0' });
    const fetchImpl = fakeFetch(200, {
      tag_name: 'v0.20.0',
      assets: [{ name: 'frostdeploy-0.20.0-linux-x64.tar.gz' }],
    });

    const latest = await checkLatestRelease(db, { fetchImpl, now: () => NOW });

    expect(latest.version).toBe('0.19.0');
    expect(latest.error).toMatch(/подпис|sign/i);
    expect(readLatest(db)?.version).toBe('0.19.0');
  });

  it('сеть упала → error, не бросает, старая версия сохранена', async () => {
    seedLatest(db, { version: '0.19.0', etag: '"abc"' });
    const fetchImpl = vi.fn(async () => {
      throw new Error('getaddrinfo ENOTFOUND api.github.com');
    });

    const latest = await checkLatestRelease(db, { fetchImpl, now: () => NOW });

    expect(latest.version).toBe('0.19.0');
    expect(latest.etag).toBe('"abc"');
    expect(latest.error).toContain('ENOTFOUND');
    expect(latest.checkedAt).toBe(NOW_ISO);
  });

  it('HTTP 403 (лимит) → error с кодом, version прежняя', async () => {
    seedLatest(db, { version: '0.19.0' });
    const fetchImpl = fakeFetch(403, { message: 'rate limit' });

    const latest = await checkLatestRelease(db, { fetchImpl, now: () => NOW });

    expect(latest.version).toBe('0.19.0');
    expect(latest.error).toContain('403');
  });

  it('с distToken шлёт Authorization: Bearer', async () => {
    const fetchImpl = fakeFetch(200, release);

    await checkLatestRelease(db, { fetchImpl, now: () => NOW, distToken: 'ghp_secret' });

    expect(sentHeaders(fetchImpl).Authorization).toBe('Bearer ghp_secret');
  });

  it('токен берётся из FD_DIST_TOKEN, а distToken: null его глушит', async () => {
    process.env.FD_DIST_TOKEN = 'ghp_env';
    const fromEnv = fakeFetch(200, release);
    await checkLatestRelease(db, { fetchImpl: fromEnv, now: () => NOW });
    expect(sentHeaders(fromEnv).Authorization).toBe('Bearer ghp_env');

    const muted = fakeFetch(200, release);
    await checkLatestRelease(db, { fetchImpl: muted, now: () => NOW, distToken: null });
    expect(sentHeaders(muted).Authorization).toBeUndefined();
  });
});

describe('readUnitState', () => {
  it.each([
    [UNIT_IDLE, 'idle', 0],
    [UNIT_RUNNING, 'running', 0],
    [UNIT_FAILED, 'failed', 1],
    [UNIT_MISSING, 'missing', 0],
  ])('%# → %s', async (stdout, state, exitStatus) => {
    const execFileImpl = execFake({ 'systemctl show': { stdout: stdout as string } });

    await expect(readUnitState({ execFileImpl })).resolves.toEqual({ state, exitStatus });
    expect(execFileImpl.mock.calls[0]![0]).toBe('systemctl');
    expect(execFileImpl.mock.calls[0]![1]).toContain('fd-selfupdate.service');
  });

  it('нет systemctl (ENOENT) → missing', async () => {
    const execFileImpl = execFake({});

    await expect(readUnitState({ execFileImpl })).resolves.toEqual({
      state: 'missing',
      exitStatus: null,
    });
  });
});

describe('startSelfUpdate', () => {
  it('зовёт валидирующий helper, который сам добавляет --no-block', () => {
    expect([...SELF_UPDATE_START_ARGV]).toEqual([
      '/usr/local/lib/frostdeploy/fd-systemctl',
      'start',
      'fd-selfupdate.service',
    ]);
  });

  it('отказ dev — даже когда всё остальное тоже мешает', async () => {
    seedLatest(db, { version: '0.20.0' });
    seedJob(db, 'queued');

    await expect(
      startSelfUpdate(
        db,
        { trigger: 'manual' },
        { execFileImpl: unitExec(UNIT_MISSING), currentVersion: () => 'dev', now: () => NOW },
      ),
    ).rejects.toMatchObject({ name: 'SelfUpdateRefusal', reason: 'dev' });
    expect(readLastRun(db)).toBeNull();
  });

  it('отказ unit_missing — вперёд running/no_update/queue_busy', async () => {
    seedLatest(db, { version: '0.20.0' });
    seedJob(db, 'queued');

    const err = await startSelfUpdate(
      db,
      { trigger: 'manual' },
      { execFileImpl: unitExec(UNIT_MISSING), currentVersion: () => '0.19.0', now: () => NOW },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SelfUpdateRefusal);
    expect((err as SelfUpdateRefusal).reason).toBe('unit_missing');
  });

  it('отказ running — вперёд no_update и queue_busy', async () => {
    seedLatest(db, { version: '0.20.0' });
    seedJob(db, 'queued');

    await expect(
      startSelfUpdate(
        db,
        { trigger: 'manual' },
        { execFileImpl: unitExec(UNIT_RUNNING), currentVersion: () => '0.19.0', now: () => NOW },
      ),
    ).rejects.toMatchObject({ reason: 'running' });
  });

  it('отказ running и когда юнит успел выгрузиться между двумя опросами', async () => {
    // Гонка: `resolvePendingRun` увидел юнит работающим и оставил `pending`, а
    // следующий `systemctl show` (уже для статуса) застал его выгруженным.
    // Без сверки с `lastRun.result` панель разрешила бы второй старт поверх
    // идущего обновления.
    seedLatest(db, { version: '0.20.0' });
    seedLastRun(db, { result: 'pending', startedAt: NOW_ISO });
    let shows = 0;
    const execFileImpl = vi.fn(async (_file: string, args: string[]) => {
      if (args[0] === 'show')
        return { stdout: shows++ === 0 ? UNIT_RUNNING : UNIT_IDLE, stderr: '' };
      return { stdout: '', stderr: '' };
    });

    await expect(
      startSelfUpdate(
        db,
        { trigger: 'manual' },
        { execFileImpl, currentVersion: () => '0.19.0', now: () => NOW },
      ),
    ).rejects.toMatchObject({ reason: 'running' });
    expect(shows).toBe(2);
  });

  it('отказ no_update — вперёд queue_busy', async () => {
    seedLatest(db, { version: '0.19.0' });
    seedJob(db, 'queued');

    await expect(
      startSelfUpdate(
        db,
        { trigger: 'manual' },
        { execFileImpl: unitExec(UNIT_IDLE), currentVersion: () => '0.19.0', now: () => NOW },
      ),
    ).rejects.toMatchObject({ reason: 'no_update' });
  });

  it('отказ queue_busy — очередь занята любым типом задания', async () => {
    seedLatest(db, { version: '0.20.0' });
    seedJob(db, 'running');

    await expect(
      startSelfUpdate(
        db,
        { trigger: 'manual' },
        { execFileImpl: unitExec(UNIT_IDLE), currentVersion: () => '0.19.0', now: () => NOW },
      ),
    ).rejects.toMatchObject({ reason: 'queue_busy' });
  });

  it('пишет last_run=pending ДО systemctl и зовёт ровно SELF_UPDATE_START_ARGV через sudo', async () => {
    seedLatest(db, { version: '0.20.0' });
    let seenAtStart: string | undefined;
    const execFileImpl = vi.fn(async (file: string, args: string[]) => {
      if (file === 'sudo') {
        seenAtStart = readLastRun(db)?.result;
        return { stdout: '', stderr: '' };
      }
      return { stdout: args[0] === 'show' ? UNIT_IDLE : '', stderr: '' };
    });

    const run = await startSelfUpdate(
      db,
      { trigger: 'manual', actor: 'artfrost' },
      { execFileImpl, currentVersion: () => '0.19.0', now: () => NOW },
    );

    const sudoCall = execFileImpl.mock.calls.find((c) => c[0] === 'sudo')!;
    expect([sudoCall[0], ...sudoCall[1]]).toEqual([
      'sudo',
      '/usr/local/lib/frostdeploy/fd-systemctl',
      'start',
      'fd-selfupdate.service',
    ]);
    expect(seenAtStart).toBe('pending');
    expect(run).toMatchObject({
      fromVersion: '0.19.0',
      toVersion: '0.20.0',
      trigger: 'manual',
      actor: 'artfrost',
      result: 'pending',
      startedAt: NOW_ISO,
    });
    expect(readLastRun(db)).toMatchObject({ result: 'pending', actor: 'artfrost' });
  });

  it('systemctl не запустился → last_run=failed с причиной, уведомление и ошибка наружу', async () => {
    // Ревью I2. Ночной путь про эту беду не узнаёт ниоткуда: планировщик пишет
    // `console.error` в журнал, куда владелец не смотрит, — парк молча стоит на
    // старой версии. Причина едет в самой записи: журнала у не стартовавшего
    // юнита нет.
    seedLatest(db, { version: '0.20.0' });
    const notify = notifySpy();
    const execFileImpl = execFake({
      'systemctl show': { stdout: UNIT_IDLE },
      'sudo /usr/local/lib/frostdeploy/fd-systemctl start': new Error(
        'sudo: a password is required',
      ),
    });

    const err = await startSelfUpdate(
      db,
      { trigger: 'auto' },
      { execFileImpl, currentVersion: () => '0.19.0', now: () => NOW, notify },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(SelfUpdateRefusal);
    expect(readLastRun(db)).toMatchObject({
      result: 'failed',
      finishedAt: NOW_ISO,
      notifiedAt: NOW_ISO,
      error: 'sudo: a password is required',
    });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![1]).toMatchObject({ result: 'failed', trigger: 'auto' });
  });

  it('причина провала старта обрезана и не тащит секреты целиком', async () => {
    seedLatest(db, { version: '0.20.0' });
    const execFileImpl = execFake({
      'systemctl show': { stdout: UNIT_IDLE },
      'sudo /usr/local/lib/frostdeploy/fd-systemctl start': new Error('x'.repeat(900)),
    });

    await startSelfUpdate(
      db,
      { trigger: 'auto' },
      { execFileImpl, currentVersion: () => '0.19.0', now: () => NOW, notify: async () => {} },
    ).catch(() => {});

    expect(readLastRun(db)?.error).toHaveLength(300);
  });
});

describe('resolvePendingRun', () => {
  it('версия сменилась, юнит idle → success, уведомление ровно один раз', async () => {
    seedLastRun(db, { result: 'pending' });
    const notify = notifySpy();
    const deps = {
      execFileImpl: unitExec(UNIT_IDLE),
      currentVersion: () => '0.20.0',
      now: () => NOW,
      notify,
    };

    const run = await resolvePendingRun(db, deps);

    expect(run).toMatchObject({
      result: 'success',
      toVersion: '0.20.0',
      finishedAt: NOW_ISO,
      notifiedAt: NOW_ISO,
    });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![1]).toMatchObject({ result: 'success', toVersion: '0.20.0' });

    // Второй проход по той же записи — прогон уже не pending, второго
    // сообщения в Telegram быть не должно.
    await resolvePendingRun(db, deps);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(readLastRun(db)?.result).toBe('success');
  });

  it('версия СМЕНИЛАСЬ, но юнит ещё running → остаётся pending, notify не звали', async () => {
    // Ревью C1. Ветка `update` CLI переставляет symlink и рестартует панель ДО
    // `healthcheck && portal_healthcheck` — новая версия уже отвечает на
    // `GET /api/system/update`, а откат впереди (до ~40 секунд). Записать здесь
    // `success` значило бы разослать «Панель обновлена» о прогоне, который
    // сейчас откатится, и снять с планировщика защиту `failed-before`: тот же
    // битый релиз пошёл бы в установку каждую ночь.
    seedLastRun(db, { result: 'pending' });
    const notify = notifySpy();

    const run = await resolvePendingRun(db, {
      execFileImpl: unitExec(UNIT_RUNNING),
      currentVersion: () => '0.20.0',
      now: () => NOW,
      notify,
    });

    expect(run?.result).toBe('pending');
    expect(run?.finishedAt).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
    expect(readLastRun(db)?.result).toBe('pending');
  });

  it('версия сменилась, юнит выгружен (missing) → success', async () => {
    // Успешный oneshot без `[Install]` systemd имеет право выгрузить вместе с
    // результатом (§7.3 спеки) — «юнита не видно» при новой версии это конец
    // прогона, а не повод ждать.
    seedLastRun(db, { result: 'pending' });
    const notify = notifySpy();

    const run = await resolvePendingRun(db, {
      execFileImpl: unitExec(UNIT_MISSING),
      currentVersion: () => '0.20.0',
      now: () => NOW,
      notify,
    });

    expect(run).toMatchObject({ result: 'success', toVersion: '0.20.0', finishedAt: NOW_ISO });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('версия сменилась, но юнит failed → failed: слово systemd сильнее номера', async () => {
    // Symlink переставлен, а юнит всё равно упал (prune, portal_healthcheck).
    // `success` тут был бы ложью в уведомлении и разрешил бы планировщику
    // повторить тот же релиз следующей ночью.
    seedLastRun(db, { result: 'pending' });
    const notify = notifySpy();

    const run = await resolvePendingRun(db, {
      execFileImpl: unitExec(UNIT_FAILED),
      currentVersion: () => '0.20.0',
      now: () => NOW,
      notify,
    });

    expect(run).toMatchObject({ result: 'failed', toVersion: '0.20.0' });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('две параллельные попытки закрыть один прогон → одна запись и один notify', async () => {
    // Ревью I1. Между чтением `lastRun` и записью результата стоит
    // `await readUnitState`; без in-flight-guard опрос карточки и тик
    // планировщика (или две вкладки) успевали оба увидеть `pending` и оба
    // отправить сообщение.
    seedLastRun(db, { result: 'pending' });
    const notify = notifySpy();
    const deps = {
      execFileImpl: unitExec(UNIT_FAILED),
      currentVersion: () => '0.19.0',
      now: () => NOW,
      notify,
    };

    const [a, b] = await Promise.all([resolvePendingRun(db, deps), resolvePendingRun(db, deps)]);

    expect(a?.result).toBe('failed');
    expect(b).toBe(a);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(readLastRun(db)).toMatchObject({ result: 'failed', notifiedAt: NOW_ISO });
  });

  it('версия та же, юнит running → остаётся pending, уведомления нет', async () => {
    seedLastRun(db, { result: 'pending' });
    const notify = notifySpy();

    const run = await resolvePendingRun(db, {
      execFileImpl: unitExec(UNIT_RUNNING),
      currentVersion: () => '0.19.0',
      now: () => NOW,
      notify,
    });

    expect(run?.result).toBe('pending');
    expect(run?.finishedAt).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
    expect(readLastRun(db)?.result).toBe('pending');
  });

  it('версия та же, юнит failed → failed с уведомлением', async () => {
    seedLastRun(db, { result: 'pending' });
    const notify = notifySpy();

    const run = await resolvePendingRun(db, {
      execFileImpl: unitExec(UNIT_FAILED),
      currentVersion: () => '0.19.0',
      now: () => NOW,
      notify,
    });

    expect(run).toMatchObject({ result: 'failed', finishedAt: NOW_ISO });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(readLastRun(db)?.result).toBe('failed');
  });

  it('версия та же, юнит idle с кодом 0 → noop (после grace-периода)', async () => {
    seedLastRun(db, { result: 'pending' });
    const notify = notifySpy();

    const run = await resolvePendingRun(db, {
      execFileImpl: unitExec(UNIT_IDLE),
      currentVersion: () => '0.19.0',
      now: () => NOW + 5 * 60_000,
      notify,
    });

    expect(run?.result).toBe('noop');
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('версия та же, юнит idle с ненулевым кодом → failed (после grace-периода)', async () => {
    seedLastRun(db, { result: 'pending' });
    const idleFailed = UNIT_IDLE.replace('ExecMainStatus=0', 'ExecMainStatus=2');

    const run = await resolvePendingRun(db, {
      execFileImpl: unitExec(idleFailed),
      currentVersion: () => '0.19.0',
      now: () => NOW + 5 * 60_000,
      notify: async () => {},
    });

    expect(run?.result).toBe('failed');
  });

  it('свежий pending + idle → ждём: --no-block вернулся до старта юнита', async () => {
    // `systemctl start --no-block` отдаёт управление, как только задание
    // ПОСТАВЛЕНО В ОЧЕРЕДЬ. В это окно `systemctl show` показывает inactive и
    // код ПРОШЛОГО прогона — закрыть прогон здесь значит потерять настоящий
    // результат и разослать «обновлять нечего» о начавшемся обновлении.
    seedLastRun(db, { result: 'pending', startedAt: NOW_ISO });
    const notify = notifySpy();

    const run = await resolvePendingRun(db, {
      execFileImpl: unitExec(UNIT_IDLE),
      currentVersion: () => '0.19.0',
      now: () => NOW + 5_000,
      notify,
    });

    expect(run?.result).toBe('pending');
    expect(run?.finishedAt).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
    expect(readLastRun(db)?.result).toBe('pending');
  });

  it('свежий pending + юнит failed → failed сразу, grace не про это', async () => {
    seedLastRun(db, { result: 'pending', startedAt: NOW_ISO });
    const notify = notifySpy();

    const run = await resolvePendingRun(db, {
      execFileImpl: unitExec(UNIT_FAILED),
      currentVersion: () => '0.19.0',
      now: () => NOW + 5_000,
      notify,
    });

    expect(run?.result).toBe('failed');
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('idle с пустым ExecMainStatus → noop: неизвестный код не провал', async () => {
    seedLastRun(db, { result: 'pending' });
    const idleUnknown = UNIT_IDLE.replace('ExecMainStatus=0', 'ExecMainStatus=');

    const run = await resolvePendingRun(db, {
      execFileImpl: unitExec(idleUnknown),
      currentVersion: () => '0.19.0',
      now: () => NOW + 5 * 60_000,
      notify: async () => {},
    });

    expect(run?.result).toBe('noop');
  });

  it('юнит выгружен, прогон свежий → ждём; старше 45 минут → failed', async () => {
    seedLastRun(db, { result: 'pending', startedAt: NOW_ISO });
    const deps = {
      execFileImpl: unitExec(UNIT_MISSING),
      currentVersion: () => '0.19.0',
      notify: async () => {},
    };

    const young = await resolvePendingRun(db, { ...deps, now: () => NOW + 30 * 60_000 });
    expect(young?.result).toBe('pending');

    const old = await resolvePendingRun(db, { ...deps, now: () => NOW + 46 * 60_000 });
    expect(old).toMatchObject({
      result: 'failed',
      finishedAt: new Date(NOW + 46 * 60_000).toISOString(),
    });
  });

  it('нет pending → null либо запись как есть, ничего не делает', async () => {
    const execFileImpl = execFake({ 'systemctl show': { stdout: UNIT_IDLE } });
    const notify = notifySpy();

    expect(await resolvePendingRun(db, { execFileImpl, notify })).toBeNull();

    seedLastRun(db, { result: 'success', finishedAt: NOW_ISO, notifiedAt: NOW_ISO });
    const run = await resolvePendingRun(db, { execFileImpl, notify });

    expect(run).toMatchObject({ result: 'success', notifiedAt: NOW_ISO });
    expect(execFileImpl).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('getSelfUpdateStatus', () => {
  it('сводит canStart/blockedReason и окно из константы', async () => {
    seedLatest(db, { version: '0.20.0', checkedAt: NOW_ISO });
    setSetting(db, SELF_UPDATE_SETTING_KEYS.autoEnabled, 'true');

    const status = await getSelfUpdateStatus(db, {
      execFileImpl: unitExec(UNIT_IDLE),
      currentVersion: () => '0.19.0',
      now: () => NOW,
    });

    expect(status).toMatchObject({
      currentVersion: '0.19.0',
      updateAvailable: true,
      unit: 'idle',
      queueBusy: false,
      canStart: true,
      blockedReason: null,
      auto: {
        enabled: true,
        windowStartHour: SELF_UPDATE_AUTO_WINDOW.startHour,
        windowEndHour: SELF_UPDATE_AUTO_WINDOW.endHour,
      },
    });
    expect(status.latest?.version).toBe('0.20.0');
    expect(status.lastRun).toBeNull();
  });

  it('очередь занята → canStart false, blockedReason queue_busy', async () => {
    seedLatest(db, { version: '0.20.0' });
    seedJob(db, 'queued');

    const status = await getSelfUpdateStatus(db, {
      execFileImpl: unitExec(UNIT_IDLE),
      currentVersion: () => '0.19.0',
      now: () => NOW,
    });

    expect(status).toMatchObject({
      queueBusy: true,
      canStart: false,
      blockedReason: 'queue_busy',
      updateAvailable: true,
    });
  });

  it('перед сборкой разрешает pending: версия сменилась → lastRun success', async () => {
    seedLatest(db, { version: '0.20.0' });
    seedLastRun(db, { result: 'pending' });
    const notify = notifySpy();

    const status = await getSelfUpdateStatus(db, {
      execFileImpl: unitExec(UNIT_IDLE),
      currentVersion: () => '0.20.0',
      now: () => NOW,
      notify,
    });

    expect(status.lastRun).toMatchObject({ result: 'success', toVersion: '0.20.0' });
    expect(status.blockedReason).toBe('no_update');
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('версия dev → blockedReason dev, updateAvailable false', async () => {
    seedLatest(db, { version: '0.20.0' });

    const status = await getSelfUpdateStatus(db, {
      execFileImpl: unitExec(UNIT_IDLE),
      currentVersion: () => 'dev',
      now: () => NOW,
    });

    expect(status).toMatchObject({ updateAvailable: false, blockedReason: 'dev', canStart: false });
  });
});

describe('readUnitJournal', () => {
  it('зовёт journalctl без sudo, делит по строкам и не тащит пустой хвост', async () => {
    const execFileImpl = execFake({ journalctl: { stdout: 'первая\nвторая\n' } });

    const lines = await readUnitJournal({ execFileImpl }, 50);

    expect(lines).toEqual(['первая', 'вторая']);
    expect(execFileImpl.mock.calls[0]![0]).toBe('journalctl');
    expect(execFileImpl.mock.calls[0]![1]).toEqual([
      '-u',
      'fd-selfupdate.service',
      '-n',
      '50',
      '--no-pager',
      '-o',
      'cat',
    ]);
  });

  it('число строк зажато в 1..2000', async () => {
    const execFileImpl = execFake({ journalctl: { stdout: '' } });

    await readUnitJournal({ execFileImpl }, 0);
    await readUnitJournal({ execFileImpl }, 99_999);

    expect(execFileImpl.mock.calls[0]![1][3]).toBe('1');
    expect(execFileImpl.mock.calls[1]![1][3]).toBe('2000');
  });

  it('нет journalctl → пустой список, не бросает', async () => {
    await expect(readUnitJournal({ execFileImpl: execFake({}) })).resolves.toEqual([]);
  });
});

describe('чтение состояния из settings', () => {
  it('isAutoUpdateEnabled — только строка true, отсутствие ключа = выключено', () => {
    expect(isAutoUpdateEnabled(db)).toBe(false);
    setSetting(db, SELF_UPDATE_SETTING_KEYS.autoEnabled, 'false');
    expect(isAutoUpdateEnabled(db)).toBe(false);
    setSetting(db, SELF_UPDATE_SETTING_KEYS.autoEnabled, 'true');
    expect(isAutoUpdateEnabled(db)).toBe(true);
  });

  it('isQueueBusy — queued и running заняты, завершённые нет', () => {
    expect(isQueueBusy(db)).toBe(false);
    seedJob(db, 'success');
    expect(isQueueBusy(db)).toBe(false);
    seedJob(db, 'queued');
    expect(isQueueBusy(db)).toBe(true);
  });

  it('битый JSON в settings не роняет чтение', () => {
    setSetting(db, SELF_UPDATE_SETTING_KEYS.latest, '{не json');
    setSetting(db, SELF_UPDATE_SETTING_KEYS.lastRun, '');

    expect(readLatest(db)).toBeNull();
    expect(readLastRun(db)).toBeNull();
    expect(getSetting(db, SELF_UPDATE_SETTING_KEYS.latest)).toBe('{не json');
  });
});
