import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects, domains, services, projectScreenshots } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { ScreenshotResult } from '../screenshot-service.js';
import { captureProjectScreenshotAfterDeploy } from '../screenshot-scheduler.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

const NOW = Date.parse('2026-09-04T12:00:00.000Z');

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
  return db;
}

interface SeedOpts {
  status?: 'created' | 'active' | 'deploying' | 'error' | 'stopped';
  domain?: string | null;
  /** Возраст последнего кадра; `undefined` — кадра нет вовсе. */
  capturedAgoMs?: number;
  failedAgoMs?: number;
  /**
   * Роль единственного сервиса проекта. `worker` — фоновая задача: маршрута в
   * Caddy у неё нет, а значит нет и адреса, у которого можно спросить кадр.
   */
  role?: 'web' | 'worker';
}

function seedProject(db: DbClient, id: string, opts: SeedOpts = {}): void {
  db.insert(projects)
    .values({
      id,
      name: id,
      serverId: 'local',
      repoUrl: `https://github.com/acme/${id}`,
      branch: 'main',
      kind: 'static',
      baseDir: `/srv/frostdeploy/${id}`,
      serviceName: `fd-${id}`,
      status: opts.status ?? 'active',
    })
    .run();
  // Строка сервиса — не декорация фикстуры: маршрут в Caddy (а с ним и весь
  // публичный адрес проекта) заводится ПО НЕЙ, и `projectPublicDomain`
  // спрашивает ровно её. Проект без сервисов не отвечает нигде.
  const role = opts.role ?? 'web';
  db.insert(services)
    .values({
      id: `s-${id}`,
      projectId: id,
      serverId: 'local',
      name: 'app',
      runtime: role === 'worker' ? 'node' : 'static',
      role,
      // Порта нет ни у того, ни у другого, и в этом вся соль: `static`
      // маршрутизируется без порта, а воркеру порт не выделяют никогда.
      port: null,
      serviceName: `fd-${id}`,
      status: 'active',
    })
    .run();
  const domain = opts.domain === undefined ? `${id}.example.com` : opts.domain;
  if (domain) {
    db.insert(domains)
      .values({ id: `d-${id}`, projectId: id, domain, isPrimary: true })
      .run();
  }
  if (opts.capturedAgoMs !== undefined) {
    db.insert(projectScreenshots)
      .values({
        projectId: id,
        bytes: Buffer.from('png'),
        contentType: 'image/png',
        sourceUrl: `https://${domain ?? 'x'}/`,
        etag: 'e',
        byteSize: 3,
        width: 1280,
        height: 800,
        capturedAt: new Date(NOW - opts.capturedAgoMs).toISOString(),
        failedAt:
          opts.failedAgoMs === undefined ? null : new Date(NOW - opts.failedAgoMs).toISOString(),
        failure: opts.failedAgoMs === undefined ? null : 'сайт не ответил',
      })
      .run();
  }
}

/**
 * Хост, на котором съёмщик РАЗВЁРНУТ. Не подделка съёмки — подделка ответа на
 * вопрос «умеет ли этот хост снимать»: `shooterState` смотрит на путь к
 * браузеру и на существование каталогов обмена, и тик обязан различать эти
 * два состояния хоста, а не только исход самой съёмки.
 */
const OK: ScreenshotResult = {
  ok: true,
  status: 'stored',
  sourceUrl: 'https://x/',
  etag: 'e',
  byteSize: 10,
  width: 1280,
  height: 800,
};

/** `persisted: false` — провал, которому в БД места не нашлось (кадра ещё нет). */
function fail(): ScreenshotResult {
  return { ok: false, code: 'capture', message: 'сайт не ответил', persisted: false };
}

/** Пишет, кого просили снять, и отвечает заранее заданной очередью исходов. */
function recorder(results: ScreenshotResult[] = [OK]) {
  const seen: string[] = [];
  let i = 0;
  return {
    seen,
    capture: async (_db: DbClient, projectId: string): Promise<ScreenshotResult> => {
      seen.push(projectId);
      return results[Math.min(i++, results.length - 1)]!;
    },
  };
}

let logs: string[] = [];

beforeEach(() => {
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => logs.push(a.join(' ')));
  vi.spyOn(console, 'warn').mockImplementation((...a) => logs.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a) => logs.push(a.join(' ')));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('captureProjectScreenshotAfterDeploy — деплою ничего не должен', () => {
  it('возвращает управление МГНОВЕННО: съёмка едет в таймер', () => {
    const db = makeDb();
    seedProject(db, 'p1');
    const rec = recorder();

    const started = Date.now();
    captureProjectScreenshotAfterDeploy(db, 'p1', { delayMs: 50, capture: rec.capture });

    expect(Date.now() - started).toBeLessThan(20);
    // И к моменту возврата съёмка ещё даже не начиналась.
    expect(rec.seen).toEqual([]);
  });

  it('снимает проект после паузы', async () => {
    const db = makeDb();
    seedProject(db, 'p1');
    const rec = recorder();

    captureProjectScreenshotAfterDeploy(db, 'p1', { delayMs: 0, capture: rec.capture });
    await vi.waitFor(() => expect(rec.seen).toEqual(['p1']));
  });

  it('занятый слот — не провал: ждёт и пробует снова', async () => {
    const db = makeDb();
    seedProject(db, 'p1');
    const rec = recorder([
      { ok: false, code: 'busy', message: 'занято', persisted: false },
      { ok: false, code: 'busy', message: 'занято', persisted: false },
      OK,
    ]);

    captureProjectScreenshotAfterDeploy(db, 'p1', {
      delayMs: 0,
      busyRetryMs: 0,
      capture: rec.capture,
    });
    await vi.waitFor(() => expect(rec.seen).toEqual(['p1', 'p1', 'p1']));
  });

  it('слот, не освободившийся за все попытки, отката НЕ вешает', async () => {
    const db = makeDb();
    seedProject(db, 'p1');
    const busy: ScreenshotResult = {
      ok: false,
      code: 'busy',
      message: 'занято',
      persisted: false,
    };
    const rec = recorder([busy]);

    captureProjectScreenshotAfterDeploy(db, 'p1', {
      delayMs: 0,
      busyRetryMs: 0,
      capture: rec.capture,
    });
    await vi.waitFor(() => expect(rec.seen.length).toBeGreaterThanOrEqual(4));

    // Занятый слот провалом ПРОЕКТА не считается: съёмка не начиналась. Раньше
    // такой кадр подбирал следующий фоновый проход; с 21.09.2026 его подберёт
    // следующий деплой или кнопка «Обновить превью» — важно здесь то, что хук
    // отступается молча, без записи провала в карточку.
    expect(logs.join('\n')).not.toMatch(/после деплоя p1/);
  });

  it('исключение съёмщика наружу НЕ выходит — деплой о нём не узнаёт', async () => {
    const db = makeDb();
    seedProject(db, 'p1');

    // Синхронный бросок — худший случай: он полетел бы прямо из тела хука.
    expect(() =>
      captureProjectScreenshotAfterDeploy(db, 'p1', {
        delayMs: 0,
        capture: (() => {
          throw new Error('браузер взорвался');
        }) as never,
      }),
    ).not.toThrow();

    await vi.waitFor(() => expect(logs.join('\n')).toMatch(/сорвалась/));
  });

  it('провал съёмки уходит в журнал панели, а не в деплой', async () => {
    const db = makeDb();
    seedProject(db, 'p1');

    captureProjectScreenshotAfterDeploy(db, 'p1', {
      delayMs: 0,
      capture: async () => fail(),
    });

    // Диагностика — в journald панели и в колонку `failure` карточки; ни
    // строки в `deployment_logs` и ни одного события в SSE (за это отвечает
    // отсутствие любого логгера деплоя среди зависимостей хука).
    await vi.waitFor(() => expect(logs.join('\n')).toMatch(/после деплоя p1/));
  });
});

/* ═════════════════════ единственная точка входа ═════════════════════ */

/**
 * Решение владельца 21.09.2026: съёмка запускается ТОЛЬКО после успешного
 * деплоя. Фоновый обход (часовой тик по самому несвежему проекту) снят.
 *
 * Замок читает исходники текстом, потому что проверять тут нечего иначе:
 * «панель не заводит таймер» — это утверждение об ОТСУТСТВИИ кода, и его
 * возвращение было бы молчаливым. Симптом вернувшегося обхода — не упавший
 * тест, а запуск браузера с чужим JavaScript каждый час на хосте с
 * SSH-ключами ко всему парку.
 */
describe('превью снимаются только после деплоя (решение владельца 21.09.2026)', () => {
  const SRC = resolve(import.meta.dirname, '../..');
  const scheduler = readFileSync(resolve(SRC, 'services/screenshot-scheduler.ts'), 'utf8');
  const index = readFileSync(resolve(SRC, 'index.ts'), 'utf8');
  const pipeline = readFileSync(resolve(SRC, 'pipeline/deploy-pipeline.ts'), 'utf8');

  it('точка старта панели не заводит обход превью', () => {
    expect(index).not.toMatch(/scheduleScreenshots/);
  });

  it('в модуле не осталось ни таймера обхода, ни выбора «самого несвежего»', () => {
    expect(scheduler).not.toMatch(/setInterval/);
    expect(scheduler).not.toMatch(/pickStaleProject|runScreenshotTick|SCREENSHOT_MAX_AGE_MS/);
  });

  it('хук после деплоя на месте и зовётся из пайплайна', () => {
    expect(scheduler).toMatch(/export function captureProjectScreenshotAfterDeploy/);
    expect(pipeline).toMatch(/captureProjectScreenshotAfterDeploy\(db, project\.id\)/);
  });
});
