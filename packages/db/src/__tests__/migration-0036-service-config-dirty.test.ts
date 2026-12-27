/**
 * MS-F10. Миграция 0036 — флаг «настройки сервиса правили после развёртывания».
 *
 * Значение по умолчанию проверяется отдельно и намеренно: объяви мы
 * существующие строки грязными, весь парк пересобрался бы на первом же деплое
 * после обновления — за правку, которой не было.
 */
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '../index.js';
import { servers, projects, services } from '../index.js';
import type { DbClient } from '../index.js';

const MIGRATIONS = resolve(import.meta.dirname, '../migrations');

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

describe('migration 0036 — services.config_dirty', () => {
  it('колонка есть и по умолчанию НЕ грязная', () => {
    const db = makeDb();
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
    // Ни слова про configDirty — ровно как вставляет пайплайн.
    db.insert(services)
      .values({
        id: 'sv1',
        projectId: 'p1',
        serverId: 's1',
        name: 'web',
        serviceName: 'fd-p1-web',
        runtime: 'node',
        role: 'web',
      })
      .run();

    const row = db.select().from(services).get();
    expect(row!.configDirty).toBe(false);
  });

  it('флаг переживает чтение как булево, а не как 0/1', () => {
    const db = makeDb();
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
    db.insert(services)
      .values({
        id: 'sv1',
        projectId: 'p1',
        serverId: 's1',
        name: 'web',
        serviceName: 'fd-p1-web',
        runtime: 'node',
        role: 'web',
        configDirty: true,
      })
      .run();

    expect(db.select().from(services).get()!.configDirty).toBe(true);
  });
});
