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
 * Миграция 0033 (v2-restore-drills-server-instance), §6.17.
 *
 * `restore_drills` опознавала цель ОДНОЙ свободной строкой `target` по
 * конвенции «`'platform'` для локального сервера, иначе serverId». Два сервера
 * с `is_local = 1` делят метку `platform`: дрилл одного читается как
 * подтверждение восстановимости другого, и слой, который не восстанавливали
 * никогда, показывается зелёным — тот же класс, что BKP-F2.
 *
 * Бэкфилл выводит слой всегда (он в конвенции однозначен), а сервер — только
 * там, где вывод однозначен: при ДВУХ локальных серверах строка `'platform'`
 * остаётся `server_id IS NULL`, «неизвестно чья». Приписать её первому
 * попавшемуся значило бы зафиксировать в данных ровно ту ложь, ради которой
 * колонка и заводится.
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

describe('миграция 0033: restore_drills.server_id / instance', () => {
  let tmpDir: string | null = null;
  let sqlite: Database.Database | null = null;

  afterEach(() => {
    if (sqlite) sqlite.close();
    sqlite = null;
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  });

  /**
   * Состояние до 0033 + строки истории.
   *
   * `extraLocalServers` — ДОПОЛНИТЕЛЬНЫЕ локальные серверы: один там уже есть,
   * его заводит миграция `0005` на каждой инсталляции (`localsrv00000001`), и
   * именно он делает обычный случай однозначным.
   */
  function setup(extraLocalServers: string[] = [], remoteServers: string[] = ['srv-remote']) {
    tmpDir = prunedMigrationsFolder('0033_v2-restore-drills-server-instance');
    sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: tmpDir });

    for (const id of extraLocalServers) {
      sqlite
        .prepare(
          `INSERT INTO servers (id, name, host, is_local, status) VALUES (?, ?, '127.0.0.1', 1, 'online')`,
        )
        .run(id, id);
    }
    for (const id of remoteServers) {
      sqlite
        .prepare(
          `INSERT INTO servers (id, name, host, is_local, status) VALUES (?, ?, '203.0.113.1', 0, 'online')`,
        )
        .run(id, id);
    }

    const platformDrill = randomHex(8);
    const sitesDrill = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO restore_drills (id, target, run_at, ok) VALUES (?, 'platform', '2026-09-01T05:00:00Z', 1)`,
      )
      .run(platformDrill);
    sqlite
      .prepare(
        `INSERT INTO restore_drills (id, target, run_at, ok) VALUES (?, 'srv-remote', '2026-09-01T05:10:00Z', 1)`,
      )
      .run(sitesDrill);

    migrate(db, { migrationsFolder: REAL_MIGRATIONS });
    return { sqlite: sqlite!, db, platformDrill, sitesDrill };
  }

  const read = (s: Database.Database, id: string) =>
    s.prepare(`SELECT target, server_id, instance FROM restore_drills WHERE id = ?`).get(id) as {
      target: string;
      server_id: string | null;
      instance: string | null;
    };

  it('накатывается на непустую таблицу и идемпотентна', () => {
    const { db } = setup();
    expect(() => migrate(db, { migrationsFolder: REAL_MIGRATIONS })).not.toThrow();
  });

  it('слой выводится всегда, метка сохраняется', () => {
    const { sqlite, platformDrill, sitesDrill } = setup();
    expect(read(sqlite, platformDrill).instance).toBe('platform');
    expect(read(sqlite, sitesDrill).instance).toBe('sites');
    // Легаси-метку миграция не трогает: её читает пред-волновая панель.
    expect(read(sqlite, platformDrill).target).toBe('platform');
    expect(read(sqlite, sitesDrill).target).toBe('srv-remote');
  });

  it('сервер выводится, когда локальный ровно один', () => {
    const { sqlite, platformDrill, sitesDrill } = setup();
    // Единственный локальный сервер инсталляции — тот, что завела миграция 0005.
    expect(read(sqlite, platformDrill).server_id).toBe('localsrv00000001');
    expect(read(sqlite, sitesDrill).server_id).toBe('srv-remote');
  });

  it('НЕ выводится при двух локальных — «неизвестно чей» вместо догадки', () => {
    const { sqlite, platformDrill, sitesDrill } = setup(['srv-panel-b']);
    expect(read(sqlite, platformDrill).server_id).toBeNull();
    // Слой sites однозначен и при неоднозначности локальных серверов.
    expect(read(sqlite, sitesDrill).server_id).toBe('srv-remote');
  });

  it('новая строка пишет обе колонки через drizzle', () => {
    const { db } = setup();
    db.insert(schema.restoreDrills)
      .values({
        target: 'platform',
        serverId: 'localsrv00000001',
        instance: 'platform',
        runAt: '2026-09-03T05:00:00Z',
        ok: true,
      })
      .run();
    const row = db
      .select()
      .from(schema.restoreDrills)
      .all()
      .find((r) => r.runAt === '2026-09-03T05:00:00Z');
    expect(row?.serverId).toBe('localsrv00000001');
    expect(row?.instance).toBe('platform');
  });
});
