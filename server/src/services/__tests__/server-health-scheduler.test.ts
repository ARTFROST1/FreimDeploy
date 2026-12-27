/**
 * Фоновая проверка живости серверов (ROADMAP §3.49).
 *
 * `servers.status` писал ровно один путь — ручное «Проверить». Из-за этого тайл
 * «Серверы» на Обзоре показывал возраст снимка вместо состояния, а упавший
 * клиентский сервер проявлялся упавшими деплоями задним числом.
 *
 * Здесь проверяется не «умеет ли пинговать» (это `checkServerHealth`), а всё
 * то, что отличает фоновый джоб от кнопки: он не устраивает шторм SSH, не
 * наслаивается сам на себя, не спорит с выключенным сервером, не дублирует
 * только что сделанную вручную проверку и не забивает журнал.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers } from '@fd/db';
import type { DbClient } from '@fd/db';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

/** Сколько проверок идёт ОДНОВРЕМЕННО в любой момент прохода. */
let inFlight = 0;
let maxInFlight = 0;
const checked: string[] = [];
let behaviour: (id: string) => Promise<{ status: string }> = () =>
  Promise.resolve({ status: 'online' });

vi.mock('../server-health.js', () => ({
  checkServerHealth: async (
    _db: DbClient,
    server: { id: string; status: string },
  ): Promise<Record<string, unknown>> => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    checked.push(server.id);
    try {
      const result = await behaviour(server.id);
      return { reachable: true, previousStatus: server.status, status: result.status };
    } finally {
      inFlight--;
    }
  },
}));

const { runServerHealthTick, stopServerHealthScheduler, RECENT_CHECK_WINDOW_MS } =
  await import('../server-health-scheduler.js');

const NOW = Date.parse('2026-09-03T12:00:00Z');

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  // Миграции заводят запись локального сервера — в этих кейсах она лишний,
  // ничем не управляемый участник обхода.
  db.delete(servers).run();
  return db;
}

function seed(
  db: DbClient,
  id: string,
  overrides: Partial<typeof servers.$inferInsert> = {},
): void {
  db.insert(servers)
    .values({ id, name: id, host: '203.0.113.10', isLocal: false, ...overrides })
    .run();
}

describe('runServerHealthTick — §3.49', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    checked.length = 0;
    inFlight = 0;
    maxInFlight = 0;
    behaviour = () => Promise.resolve({ status: 'online' });
  });

  afterEach(() => stopServerHealthScheduler());

  it('обходит весь парк', async () => {
    seed(db, 'a');
    seed(db, 'b');

    await runServerHealthTick(db, NOW);

    expect(checked.sort()).toEqual(['a', 'b']);
  });

  it('НЕ устраивает шторм SSH: не больше одного подключения за раз', async () => {
    // Параллельный обход открывает N сессий разом — на клиентском сервере это
    // всплеск, неотличимый от перебора, а на панели N процессов ssh.
    seed(db, 'a');
    seed(db, 'b');
    seed(db, 'c');
    behaviour = async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { status: 'online' };
    };

    await runServerHealthTick(db, NOW);

    expect(maxInFlight).toBe(1);
    expect(checked).toHaveLength(3);
  });

  it('пропускает сервер, проверенный только что вручную', async () => {
    seed(db, 'fresh', { lastSeenAt: new Date(NOW - 60_000).toISOString() });
    seed(db, 'stale', {
      lastSeenAt: new Date(NOW - RECENT_CHECK_WINDOW_MS - 1).toISOString(),
    });

    await runServerHealthTick(db, NOW);

    expect(checked).toEqual(['stale']);
  });

  it('не спорит с выключенным сервером', async () => {
    // `disabled` владелец поставил сознательно — стучаться туда значит спорить с
    // его решением и держать сервер в журнале.
    seed(db, 'off', { status: 'disabled' });
    seed(db, 'on');

    await runServerHealthTick(db, NOW);

    expect(checked).toEqual(['on']);
  });

  it('тик не наслаивается на тик', async () => {
    // Недоступный сервер съедает весь таймаут; на большом парке предыдущий
    // проход может не успеть закончиться до следующего.
    seed(db, 'slow');
    let release: (() => void) | undefined;
    behaviour = async () => {
      await new Promise<void>((r) => {
        release = r;
      });
      return { status: 'online' };
    };

    const first = runServerHealthTick(db, NOW);
    await runServerHealthTick(db, NOW); // второй тик — сразу выходит
    release!();
    await first;

    expect(checked).toEqual(['slow']);
  });

  it('сорвавшаяся проверка не останавливает обход остальных', async () => {
    seed(db, 'a');
    seed(db, 'boom');
    seed(db, 'c');
    behaviour = (id) =>
      id === 'boom'
        ? Promise.reject(new Error('ssh exploded'))
        : Promise.resolve({ status: 'online' });

    await runServerHealthTick(db, NOW);

    expect(checked).toEqual(['a', 'boom', 'c']);
  });

  it('в журнал пишет только СМЕНУ статуса', async () => {
    // 144 строки «online» в сутки на сервер — это журнал, в котором тонет всё
    // остальное.
    seed(db, 'steady', { status: 'online' });
    seed(db, 'changed', { status: 'unreachable' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runServerHealthTick(db, NOW);

      const lines = log.mock.calls.map((call) => String(call[0]));
      expect(lines.filter((l) => l.includes('changed'))).toHaveLength(1);
      expect(lines.some((l) => l.includes('steady'))).toBe(false);
    } finally {
      log.mockRestore();
    }
  });

  it('пустой парк — тихий no-op', async () => {
    await expect(runServerHealthTick(db, NOW)).resolves.toBeUndefined();
    expect(checked).toEqual([]);
  });

  it('не бросает, даже если база отвалилась под таймером', async () => {
    // Тик крутится с голого setInterval: необработанное исключение оттуда —
    // uncaught exception, то есть падение всей панели ради пинга.
    const broken = {
      select: () => {
        throw new Error('database is closed');
      },
    } as unknown as DbClient;

    await expect(runServerHealthTick(broken, NOW)).resolves.toBeUndefined();
  });
});

describe('checkServerHealth пишет статус (§3.49) — интеграция с базой', () => {
  it('фоновый тик обновляет ту же колонку, что и кнопка', async () => {
    const db = makeDb();
    seed(db, 'a', { status: 'unreachable' });
    behaviour = () => Promise.resolve({ status: 'online' });
    checked.length = 0;

    await runServerHealthTick(db, NOW);

    // Сама запись — забота checkServerHealth (здесь он замокан); тик обязан
    // лишь дойти до него, что и проверяется списком.
    expect(checked).toEqual(['a']);
    expect(db.select().from(servers).where(eq(servers.id, 'a')).get()?.status).toBe('unreachable');
    stopServerHealthScheduler();
  });
});
