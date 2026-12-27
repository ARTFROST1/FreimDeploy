import { describe, it, expect, beforeEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { vi } from 'vitest';
import * as schema from '@fd/db';
import { jobs } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Role } from '@fd/shared';
import { SELF_UPDATE_SETTING_KEYS } from '@fd/shared';
import { createSystemRouter } from '../system.js';
import settingsRouter from '../settings.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';
import { setSetting } from '../../services/settings-service.js';
import { AUDIT_EVENTS, listAudit } from '../../services/audit-service.js';
import { ensureOwnerUser } from '../../services/user-service.js';
import type { SelfUpdateDeps } from '../../services/self-update-service.js';

/**
 * Task 6 — `/api/system/update*` (спека §4.6). Мелкие фейки exec/fetch скопированы
 * из `self-update-service.test.ts` (Task 4), а не импортированы: у теста своя
 * копия, чтобы правки одного файла не двигали другой исподтишка.
 */

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function makeApp(db: DbClient, role: Role, deps: SelfUpdateDeps = {}, userId?: string) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  // `audit_log.user_id` is a real FK — a made-up caller id makes the audit
  // write fail (best-effort: swallowed), so the one test that asserts on the
  // trail passes the id of a row `ensureOwnerUser` actually created.
  app.use('*', withUser({ role, ...(userId ? { id: userId } : {}) }));
  app.route('/api/system', createSystemRouter(deps));
  return app;
}

function makeSettingsApp(db: DbClient, role: Role = 'owner') {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  // Как и в `makeApp` — реальная строка в `users`, чтобы PUT'ов
  // `settings.changed` аудит не спотыкался о FK и тест не шумел в stderr.
  const ownerId = ensureOwnerUser(db, 'settings-owner-hash').id;
  app.use('*', withUser({ role, id: ownerId }));
  app.route('/api/settings', settingsRouter);
  return app;
}

/** Ответ GitHub `releases/latest` — годный (тег + оба ассета). */
const release = {
  tag_name: 'v0.20.0',
  assets: [
    { name: 'frostdeploy-0.20.0-linux-x64.tar.gz' },
    { name: 'frostdeploy-0.20.0-linux-x64.tar.gz.sig' },
  ],
};

function fakeFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  return vi.fn(
    async () => new Response(status === 304 ? null : JSON.stringify(body), { status, headers }),
  );
}

/** Подменённый `execFile`: ключ карты — префикс склеенного argv. */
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

/** Юнит `idle`, `sudo fd-systemctl start` — успешный, `journalctl` отдаёт строки. */
function unitExec(extra: Record<string, { stdout?: string; code?: number } | Error> = {}) {
  return execFake({
    'systemctl show': { stdout: UNIT_IDLE },
    'sudo /usr/local/lib/frostdeploy/fd-systemctl start': { stdout: '' },
    'journalctl -u': { stdout: 'line one\nline two\n' },
    ...extra,
  });
}

/**
 * Юнит отвечает `idle` на первый опрос статуса (маршрутный предчек) и
 * `running` на второй (внутри `startSelfUpdate`) — гонка между двумя
 * проверками одного и того же статуса в одном запросе.
 */
function raceToRunningExec() {
  let showCalls = 0;
  return vi.fn(async (file: string, args: string[]) => {
    const key = [file, ...args].join(' ');
    if (key.startsWith('systemctl show')) {
      showCalls += 1;
      return { stdout: showCalls === 1 ? UNIT_IDLE : UNIT_RUNNING, stderr: '' };
    }
    if (key.startsWith('sudo /usr/local/lib/frostdeploy/fd-systemctl start')) {
      return { stdout: '', stderr: '' };
    }
    throw Object.assign(new Error(`ENOENT ${key}`), { code: 'ENOENT' });
  });
}

function seedLatest(db: DbClient, version: string): void {
  setSetting(
    db,
    SELF_UPDATE_SETTING_KEYS.latest,
    JSON.stringify({ version, tag: `v${version}`, checkedAt: new Date().toISOString() }),
  );
}

function seedJob(db: DbClient, status: 'queued' | 'running'): void {
  db.insert(jobs).values({ type: 'deploy', payload: '{}', status }).run();
}

let db: DbClient;

beforeEach(() => {
  db = makeDb();
});

describe('GET /api/system/update', () => {
  it('доступен оператору, отдаёт SelfUpdateStatus', async () => {
    const execFileImpl = unitExec();
    const app = makeApp(db, 'operator', { execFileImpl, currentVersion: () => '0.19.0' });

    const res = await app.request('/api/system/update');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.currentVersion).toBe('0.19.0');
  });
});

describe('POST /api/system/update/check', () => {
  it('403 оператору', async () => {
    const app = makeApp(db, 'operator', {
      execFileImpl: unitExec(),
      currentVersion: () => '0.19.0',
    });
    const res = await app.request('/api/system/update/check', { method: 'POST' });
    expect(res.status).toBe(403);
  });

  it('владельцу делает свежую проверку', async () => {
    const fetchImpl = fakeFetch(200, release);
    const app = makeApp(db, 'owner', {
      execFileImpl: unitExec(),
      fetchImpl,
      currentVersion: () => '0.19.0',
    });

    const res = await app.request('/api/system/update/check', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.latest.version).toBe('0.20.0');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/system/update', () => {
  it('403 оператору', async () => {
    const app = makeApp(db, 'operator', {
      execFileImpl: unitExec(),
      currentVersion: () => '0.19.0',
    });
    const res = await app.request('/api/system/update', { method: 'POST' });
    expect(res.status).toBe(403);
  });

  it('409 UPDATE_BLOCKED с reason queue_busy при занятой очереди', async () => {
    seedLatest(db, '0.20.0');
    seedJob(db, 'running');
    const app = makeApp(db, 'owner', {
      execFileImpl: unitExec(),
      currentVersion: () => '0.19.0',
    });

    const res = await app.request('/api/system/update', { method: 'POST' });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('UPDATE_BLOCKED');
    expect(body.error.reason).toBe('queue_busy');
  });

  it('202, аудит panel.update_started с from/to, sudo вызван', async () => {
    seedLatest(db, '0.20.0');
    const execFileImpl = unitExec();
    const ownerId = ensureOwnerUser(db, 'owner-hash').id;
    const app = makeApp(db, 'owner', { execFileImpl, currentVersion: () => '0.19.0' }, ownerId);

    const res = await app.request('/api/system/update', { method: 'POST' });
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.success).toBe(true);

    const entries = listAudit(db, { event: AUDIT_EVENTS.panelUpdateStarted });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.username).toBe('owner');
    expect(entries[0]!.details).toEqual({ from: '0.19.0', to: '0.20.0' });

    const sudoCalled = execFileImpl.mock.calls.some(
      ([file, args]) =>
        file === 'sudo' && (args as string[])[0] === '/usr/local/lib/frostdeploy/fd-systemctl',
    );
    expect(sudoCalled).toBe(true);
  });

  it('409 при отказе внутри startSelfUpdate (гонка): текст как у blockedMessage, аудит не пишется', async () => {
    seedLatest(db, '0.20.0');
    const app = makeApp(db, 'owner', {
      execFileImpl: raceToRunningExec(),
      currentVersion: () => '0.19.0',
    });

    const res = await app.request('/api/system/update', { method: 'POST' });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('UPDATE_BLOCKED');
    expect(body.error.reason).toBe('running');
    expect(body.error.message).toBe('Обновление уже идёт');

    expect(listAudit(db, { event: AUDIT_EVENTS.panelUpdateStarted })).toHaveLength(0);
  });
});

describe('GET /api/system/update/log', () => {
  it('403 оператору', async () => {
    const app = makeApp(db, 'operator', { execFileImpl: unitExec() });
    const res = await app.request('/api/system/update/log');
    expect(res.status).toBe(403);
  });

  it('владельцу строки журнала', async () => {
    const execFileImpl = unitExec();
    const app = makeApp(db, 'owner', { execFileImpl });

    const res = await app.request('/api/system/update/log?lines=50');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.lines).toEqual(['line one', 'line two']);
  });
});

describe('PUT /api/settings — self_update_auto_enabled', () => {
  it("сохраняет 'true'", async () => {
    const app = makeSettingsApp(db);
    const res = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ self_update_auto_enabled: 'true' }),
    });
    expect(res.status).toBe(200);

    const get = await (await app.request('/api/settings')).json();
    expect(get.data.self_update_auto_enabled).toBe('true');
  });

  it('отклоняет произвольное значение (400)', async () => {
    const app = makeSettingsApp(db);
    const res = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ self_update_auto_enabled: 'maybe' }),
    });
    expect(res.status).toBe(400);
  });
});
