import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects, deployments, services } from '@fd/db';
import type { DbClient } from '@fd/db';
import {
  parseTimestamp,
  envChangedSinceLastSuccess,
  servicesChangedSinceLastSuccess,
} from '../env-stale.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

// The predicate behind BOTH the pipeline's same-SHA rebuild and the API's
// `envStale` banner. Every case here is a state the panel can actually reach.
describe('parseTimestamp', () => {
  it('reads the SQLite space form as UTC, not local time', () => {
    // datetime('now') — no 'T', no zone. Handing this to Date directly makes it
    // LOCAL time, which is hours off from everything it gets compared with.
    expect(parseTimestamp('2026-08-12 10:00:00')).toBe(Date.parse('2026-08-12T10:00:00Z'));
  });

  it("reads a 'T' form WITHOUT a zone as UTC too", () => {
    expect(parseTimestamp('2026-08-12T10:00:00')).toBe(Date.parse('2026-08-12T10:00:00Z'));
    expect(parseTimestamp('2026-08-12T10:00:00.123')).toBe(Date.parse('2026-08-12T10:00:00.123Z'));
  });

  it('passes a zoned timestamp through untouched', () => {
    expect(parseTimestamp('2026-08-12T10:00:00.123Z')).toBe(Date.parse('2026-08-12T10:00:00.123Z'));
    // An explicit offset is unambiguous and must NOT get a 'Z' bolted on.
    expect(parseTimestamp('2026-08-12T13:00:00+03:00')).toBe(Date.parse('2026-08-12T10:00:00Z'));
  });

  it('returns NaN for garbage (callers branch on it)', () => {
    expect(Number.isNaN(parseTimestamp('not a timestamp'))).toBe(true);
  });
});

describe('envChangedSinceLastSuccess', () => {
  let db: DbClient;

  const seedDeployment = (
    id: string,
    status: 'success' | 'failed',
    startedAt: string | null,
    finishedAt: string | null,
  ) =>
    db
      .insert(deployments)
      .values({ id, projectId: 'p1', commitSha: 'abc', status, startedAt, finishedAt })
      .run();

  beforeEach(() => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    db = drizzle(sqlite, { schema }) as unknown as DbClient;
    migrate(db as never, { migrationsFolder: MIGRATIONS });
    db.insert(servers).values({ id: 's1', name: 's1', host: '127.0.0.1', isLocal: true }).run();
    db.insert(projects)
      .values({
        id: 'p1',
        name: 'p1',
        serverId: 's1',
        repoUrl: 'https://github.com/x/y',
        kind: 'static',
        baseDir: '/srv/p1',
        serviceName: 'fd-p1',
      })
      .run();
  });

  it('is false when the marker is NULL (env never touched)', () => {
    seedDeployment('d1', 'success', '2026-08-12T10:00:00.000Z', '2026-08-12T10:05:00.000Z');
    expect(envChangedSinceLastSuccess(db, 'p1', null)).toBe(false);
  });

  it('is false when the env was written before the live build started', () => {
    seedDeployment('d1', 'success', '2026-08-12T10:00:00.000Z', '2026-08-12T10:05:00.000Z');
    expect(envChangedSinceLastSuccess(db, 'p1', '2026-08-12T09:59:59.999Z')).toBe(false);
  });

  it('is true when the env was written after the live build finished', () => {
    seedDeployment('d1', 'success', '2026-08-12T10:00:00.000Z', '2026-08-12T10:05:00.000Z');
    expect(envChangedSinceLastSuccess(db, 'p1', '2026-08-12T10:05:00.001Z')).toBe(true);
  });

  // The F-2 case: a build reads its env moments after started_at and runs for
  // minutes. An env write inside that window is NOT in the build, yet it is
  // older than finished_at — comparing against the finish would skip the next
  // same-SHA deploy and serve stale values forever.
  it('is true for an env write made DURING the live build (between start and finish)', () => {
    seedDeployment('d1', 'success', '2026-08-12T10:00:00.000Z', '2026-08-12T10:05:00.000Z');
    expect(envChangedSinceLastSuccess(db, 'p1', '2026-08-12T10:02:30.000Z')).toBe(true);
  });

  it('treats an exact tie with the start as changed', () => {
    seedDeployment('d1', 'success', '2026-08-12T10:00:00.000Z', '2026-08-12T10:05:00.000Z');
    expect(envChangedSinceLastSuccess(db, 'p1', '2026-08-12T10:00:00.000Z')).toBe(true);
  });

  it('falls back to finished_at for a skip row, which never sets started_at', () => {
    // The build-skip path writes a success row with a finish and no start.
    seedDeployment('d1', 'success', null, '2026-08-12T10:05:00.000Z');
    expect(envChangedSinceLastSuccess(db, 'p1', '2026-08-12T10:04:59.999Z')).toBe(false);
    expect(envChangedSinceLastSuccess(db, 'p1', '2026-08-12T10:05:00.001Z')).toBe(true);
  });

  it('ignores deployments that did not succeed', () => {
    // A failed deploy published nothing, so it cannot be the live build. Only
    // the older SUCCESS counts, and the marker post-dates it.
    seedDeployment('d1', 'success', '2026-08-12T10:00:00.000Z', '2026-08-12T10:05:00.000Z');
    seedDeployment('d2', 'failed', '2026-08-12T12:00:00.000Z', '2026-08-12T12:01:00.000Z');
    expect(envChangedSinceLastSuccess(db, 'p1', '2026-08-12T11:00:00.000Z')).toBe(true);
  });

  it('uses the LATEST success, not the first', () => {
    seedDeployment('d1', 'success', '2026-08-12T10:00:00.000Z', '2026-08-12T10:05:00.000Z');
    seedDeployment('d2', 'success', '2026-08-12T12:00:00.000Z', '2026-08-12T12:05:00.000Z');
    expect(envChangedSinceLastSuccess(db, 'p1', '2026-08-12T11:00:00.000Z')).toBe(false);
  });

  it('is true when the marker is set but no successful deployment exists', () => {
    seedDeployment('d1', 'failed', '2026-08-12T10:00:00.000Z', '2026-08-12T10:01:00.000Z');
    expect(envChangedSinceLastSuccess(db, 'p1', '2026-08-12T09:00:00.000Z')).toBe(true);
  });

  it('is true when a timestamp is unparseable (rebuild beats a stale skip)', () => {
    seedDeployment('d1', 'success', 'nonsense', null);
    expect(envChangedSinceLastSuccess(db, 'p1', '2026-08-12T10:00:00.000Z')).toBe(true);
  });

  it('mixes the SQLite space form and the JS ISO form correctly', () => {
    // env_updated_at used to be datetime('now'); rows written before that fix
    // still compare correctly, and a space-form value must not sort by its
    // ASCII (' ' < 'T') against an ISO one.
    seedDeployment('d1', 'success', '2026-08-12T10:00:00.000Z', '2026-08-12T10:05:00.000Z');
    expect(envChangedSinceLastSuccess(db, 'p1', '2026-08-12 10:30:00')).toBe(true);
    expect(envChangedSinceLastSuccess(db, 'p1', '2026-08-12 09:30:00')).toBe(false);
  });
});

/**
 * MS-F7 (живой прогон MS-5, 2026-09-05). Пропуск сборки по совпадению SHA
 * спрашивал две вещи: тот же ли коммит и не поехали ли переменные. Состав
 * сервисов не спрашивал никто.
 *
 * Владелец добавил сервис в интерфейсе, нажал «Деплой» — и получил зелёный
 * `success` за 0 мс со строкой «Already deployed — skipping build». Юнита нет,
 * `shared/env/<сервис>.env` нет, процесса нет; от очень быстрой сборки это в
 * панели неотличимо. Проверено на стенде 157: три сервиса в БД, два юнита на
 * машине.
 */
describe('servicesChangedSinceLastSuccess (MS-F7)', () => {
  let db: DbClient;

  const seedService = (
    id: string,
    name: string,
    status: 'created' | 'active' | 'stopped',
    configDirty = false,
  ) =>
    db
      .insert(services)
      .values({
        id,
        projectId: 'p1',
        serverId: 's1',
        name,
        serviceName: `fd-p1-${name}`,
        runtime: 'node',
        role: 'web',
        status,
        configDirty,
      })
      .run();

  beforeEach(() => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    db = drizzle(sqlite, { schema }) as unknown as DbClient;
    migrate(db as never, { migrationsFolder: MIGRATIONS });
    db.insert(servers).values({ id: 's1', name: 's1', host: '127.0.0.1', isLocal: true }).run();
    db.insert(projects)
      .values({
        id: 'p1',
        name: 'p1',
        serverId: 's1',
        repoUrl: 'https://github.com/x/y',
        kind: 'node',
        baseDir: '/srv/p1',
        serviceName: 'fd-p1',
      })
      .run();
  });

  it('сервис, который ещё ни разу не разворачивали → пересобрать', () => {
    // Ровно состояние стенда 157 после MS-5: два развёрнутых и один добавленный
    // через интерфейс.
    seedService('sv1', 'web', 'active');
    seedService('sv2', 'bot', 'active');
    seedService('sv3', 'worker2', 'created');
    expect(servicesChangedSinceLastSuccess(db, 'p1')).toBe(true);
  });

  it('все сервисы уже развёрнуты → пропуск законен', () => {
    seedService('sv1', 'web', 'active');
    seedService('sv2', 'bot', 'active');
    expect(servicesChangedSinceLastSuccess(db, 'p1')).toBe(false);
  });

  /**
   * Правило не должно зависеть от часов: первая версия сравнивала времена
   * строк с временем деплоя, и на разной точности (`datetime('now')` округляет
   * до секунды, пайплайн пишет миллисекунды) быстрый деплой то попадал в свою
   * же секунду, то нет. Тест пропуска зеленел в одиночку и краснел в наборе.
   */
  it('строку завёл САМ деплой и довёл до active — это не «изменение»', () => {
    db.insert(deployments)
      .values({
        id: 'd1',
        projectId: 'p1',
        commitSha: 'abc',
        status: 'success',
        startedAt: '2026-09-05T10:00:00.000Z',
        finishedAt: '2026-09-05T10:00:00.400Z',
      })
      .run();
    seedService('sv1', 'web', 'active');
    expect(servicesChangedSinceLastSuccess(db, 'p1')).toBe(false);
  });

  it('остановленный сервис в расчёт не идёт — его юнита и не должно быть', () => {
    seedService('sv1', 'web', 'active');
    seedService('sv2', 'gone', 'stopped');
    expect(servicesChangedSinceLastSuccess(db, 'p1')).toBe(false);
  });

  /**
   * MS-F10. Второе «ещё не на машине»: сервис РАЗВЁРНУТ, но его настройки
   * правили после этого. Статус остаётся `active`, SHA и переменные не
   * меняются — без флага деплой отвечал зелёным success за 0 мс, а сервис
   * продолжал работать по старым настройкам. Поймано живьём 2026-09-06: сменил
   * команду сборки у `web` и получил «Already deployed — skipping build».
   */
  it('настройки развёрнутого сервиса правили → пересобрать', () => {
    seedService('sv1', 'web', 'active', true);
    expect(servicesChangedSinceLastSuccess(db, 'p1')).toBe(true);
  });

  it('флаг снят — пропуск снова законен', () => {
    seedService('sv1', 'web', 'active', false);
    expect(servicesChangedSinceLastSuccess(db, 'p1')).toBe(false);
  });

  it('остановленный сервис с правкой не тянет пересборку', () => {
    // Его юнита на машине и не должно быть — разворачивать нечего.
    seedService('sv1', 'web', 'active', false);
    seedService('sv2', 'gone', 'stopped', true);
    expect(servicesChangedSinceLastSuccess(db, 'p1')).toBe(false);
  });

  it('сервисов нет вовсе — пересобирать нечего', () => {
    expect(servicesChangedSinceLastSuccess(db, 'p1')).toBe(false);
  });

  it('чужой проект не влияет', () => {
    db.insert(projects)
      .values({
        id: 'p2',
        name: 'p2',
        serverId: 's1',
        repoUrl: 'https://github.com/x/z',
        kind: 'node',
        baseDir: '/srv/p2',
        serviceName: 'fd-p2',
      })
      .run();
    db.insert(services)
      .values({
        id: 'other',
        projectId: 'p2',
        serverId: 's1',
        name: 'web',
        serviceName: 'fd-p2-web',
        runtime: 'node',
        role: 'web',
        status: 'created',
      })
      .run();
    seedService('sv1', 'web', 'active');
    expect(servicesChangedSinceLastSuccess(db, 'p1')).toBe(false);
  });
});
