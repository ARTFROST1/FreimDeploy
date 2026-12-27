/**
 * §4.3. Миграция 0037 — числовая личность репозитория.
 *
 * Проверяется ровно то, на чём держится самолечение: колонка существует,
 * умолчание — NULL (а не 0, который значил бы «репозиторий с id ноль»), и
 * ограничения уникальности НЕТ — два проекта законно смотрят в один
 * репозиторий.
 */
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '../index.js';
import { servers, projects } from '../index.js';
import type { DbClient } from '../index.js';

const MIGRATIONS = resolve(import.meta.dirname, '../migrations');

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function addProject(db: DbClient, id: string, repoUrl: string, githubRepoId?: number) {
  db.insert(projects)
    .values({
      id,
      name: id,
      serverId: 's1',
      repoUrl,
      kind: 'node',
      baseDir: `/srv/${id}`,
      serviceName: `fd-${id}`,
      ...(githubRepoId === undefined ? {} : { githubRepoId }),
    })
    .run();
}

describe('migration 0037 — projects.github_repo_id', () => {
  it('проект, заведённый без id, получает NULL — «ещё не выяснено», а не ноль', () => {
    const db = makeDb();
    db.insert(servers).values({ id: 's1', name: 's1', host: '127.0.0.1', isLocal: true }).run();
    addProject(db, 'p1', 'https://github.com/acme/shop');

    const row = db.select().from(projects).get();
    expect(row!.githubRepoId).toBeNull();
  });

  it('id сохраняется и читается числом', () => {
    const db = makeDb();
    db.insert(servers).values({ id: 's1', name: 's1', host: '127.0.0.1', isLocal: true }).run();
    addProject(db, 'p1', 'https://github.com/acme/shop', 823_456_789);

    const row = db.select().from(projects).get();
    expect(row!.githubRepoId).toBe(823_456_789);
  });

  it('два проекта на ОДИН репозиторий разрешены — уникальности тут быть не должно', () => {
    const db = makeDb();
    db.insert(servers).values({ id: 's1', name: 's1', host: '127.0.0.1', isLocal: true }).run();
    addProject(db, 'prod', 'https://github.com/acme/shop', 42);
    expect(() => addProject(db, 'staging', 'https://github.com/acme/shop', 42)).not.toThrow();

    expect(db.select().from(projects).all()).toHaveLength(2);
  });
});
