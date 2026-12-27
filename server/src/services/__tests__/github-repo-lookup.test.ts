/**
 * §4.3 — «как этот репозиторий зовут сейчас».
 *
 * Весь смысл функции в том, что GitHub сам следует за переносом: спрашиваем
 * по адресу, который уже устарел, и получаем актуальное имя. Проверяется это
 * и все способы НЕ получить ответ — каждый из них обязан читаться вызывающим
 * как «не знаю», а не как поломка.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import { lookupGithubRepoIdentity } from '../github-repo-lookup.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('lookupGithubRepoIdentity', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('спрашивает старым именем и возвращает то, которым GitHub зовёт репозиторий теперь', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(String(url));
        return jsonResponse({ id: 555, full_name: 'rts696/les-mubles' });
      }),
    );

    const identity = await lookupGithubRepoIdentity(db, 'https://github.com/ARTFROST1/Les-Mubles');

    expect(urls).toEqual(['https://api.github.com/repos/artfrost1/les-mubles']);
    expect(identity).toEqual({ repoId: 555, fullName: 'rts696/les-mubles' });
  });

  it('репозиторий не на github.com — наружу не ходим вовсе', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    expect(await lookupGithubRepoIdentity(db, 'https://gitlab.com/acme/shop')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('404 и 403 читаются как «не знаю», а не как ошибка', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ message: 'Not Found' }, 404)),
    );
    expect(await lookupGithubRepoIdentity(db, 'https://github.com/acme/gone')).toBeNull();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ message: 'rate limited' }, 403)),
    );
    expect(await lookupGithubRepoIdentity(db, 'https://github.com/acme/shop')).toBeNull();
  });

  it('ответ без пригодных id или имени не превращается в мусорную личность', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ full_name: 'acme/shop' })),
    );
    expect(await lookupGithubRepoIdentity(db, 'https://github.com/acme/shop')).toBeNull();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ id: 1.5, full_name: 'acme/shop' })),
    );
    expect(await lookupGithubRepoIdentity(db, 'https://github.com/acme/shop')).toBeNull();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ id: 7, full_name: '' })),
    );
    expect(await lookupGithubRepoIdentity(db, 'https://github.com/acme/shop')).toBeNull();
  });
});
