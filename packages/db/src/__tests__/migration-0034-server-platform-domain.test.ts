import { describe, it, expect, afterEach } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  cpSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from '../schema';
import { randomHex } from '../utils';

/**
 * Миграция 0034 (v2-server-platform-domain), PLT-F22.
 *
 * Домен платформы был ОДНОЙ настройкой на установку, и платформенный адрес
 * проекта выводился из неё независимо от сервера. На парке из двух серверов
 * проект второго получал имя, A-запись которого указывает на первый: панель
 * показывала «Активен» и ссылку, отдающую ошибку TLS (живой прогон
 * 2026-09-03).
 *
 * Требование к самой миграции ровно одно и оно про безопасность обновления:
 * колонка обязана появиться ПУСТОЙ у всех существующих серверов. Пустая
 * означает «своего домена нет» и возвращает прежнее поведение — общую
 * настройку. Проставь миграция что-нибудь «разумное» задним числом, и парк
 * получил бы смену адресов у работающих сайтов на ровном месте.
 */
const REAL_MIGRATIONS = resolve(import.meta.dirname, '..', 'migrations');

interface JournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}
interface Journal {
  version: string;
  dialect: string;
  entries: JournalEntry[];
}

function prunedMigrationsFolder(excludeTag: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'fd-migrations-'));
  const realJournal: Journal = JSON.parse(
    readFileSync(join(REAL_MIGRATIONS, 'meta', '_journal.json'), 'utf8'),
  );
  const excludedEntry = realJournal.entries.find((e) => e.tag === excludeTag);
  if (!excludedEntry) throw new Error(`No journal entry for tag ${excludeTag}`);
  const keptEntries = realJournal.entries.filter((e) => e.idx < excludedEntry.idx);

  mkdirSync(join(dir, 'meta'));
  for (const entry of keptEntries) {
    cpSync(join(REAL_MIGRATIONS, `${entry.tag}.sql`), join(dir, `${entry.tag}.sql`));
    const snapshotName = `${entry.tag.split('_')[0]}_snapshot.json`;
    if (existsSync(join(REAL_MIGRATIONS, 'meta', snapshotName))) {
      cpSync(join(REAL_MIGRATIONS, 'meta', snapshotName), join(dir, 'meta', snapshotName));
    }
  }
  writeFileSync(
    join(dir, 'meta', '_journal.json'),
    JSON.stringify({ ...realJournal, entries: keptEntries }, null, 2),
  );
  return dir;
}

describe('миграция 0034: servers.platform_domain', () => {
  let tmpDir: string | null = null;
  let sqlite: Database.Database | null = null;

  afterEach(() => {
    if (sqlite) sqlite.close();
    sqlite = null;
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  });

  /** База в состоянии ДО 0034 плюс пара серверов. */
  function seedBefore(extraServers: string[] = []) {
    tmpDir = prunedMigrationsFolder('0034_v2-server-platform-domain');
    const file = join(mkdtempSync(join(tmpdir(), 'fd-db-')), 'data.db');
    sqlite = new Database(file);
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });
    migrate(db as never, { migrationsFolder: tmpDir });

    for (const name of extraServers) {
      sqlite
        .prepare(
          'INSERT INTO servers (id, name, host, ssh_port, ssh_user, status, profile) ' +
            "VALUES (?, ?, ?, 22, 'frostdeploy', 'online', 'owner')",
        )
        .run(randomHex(8), name, '203.0.113.10');
    }
    return { db, file };
  }

  it('колонки до миграции нет', () => {
    seedBefore();
    const cols = sqlite!.prepare('PRAGMA table_info(servers)').all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).not.toContain('platform_domain');
  });

  it('после миграции колонка есть и ПУСТА у всех существующих серверов', () => {
    seedBefore(['stand-157', 'stand-158']);
    migrate(drizzle(sqlite!, { schema }) as never, { migrationsFolder: REAL_MIGRATIONS });

    const cols = sqlite!.prepare('PRAGMA table_info(servers)').all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toContain('platform_domain');

    const rows = sqlite!.prepare('SELECT name, platform_domain FROM servers').all() as Array<{
      name: string;
      platform_domain: string | null;
    }>;
    // Локальный сервер заводит миграция 0005, плюс два наших.
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const r of rows) expect(r.platform_domain).toBeNull();
  });

  it('миграция идемпотентна: повторный прогон ничего не ломает', () => {
    seedBefore(['stand-157']);
    const db = drizzle(sqlite!, { schema });
    migrate(db as never, { migrationsFolder: REAL_MIGRATIONS });
    expect(() => migrate(db as never, { migrationsFolder: REAL_MIGRATIONS })).not.toThrow();
  });
});
