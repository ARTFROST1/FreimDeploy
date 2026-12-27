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
 * Миграция 0032 (v2-restore-runs-created-overwritten), §6.17. Хелпер
 * `fd-restore-apply` всегда отвечал четырьмя числами
 * (`{"ok":true,"files":N,"bytes":N,"created":N,"overwritten":N}`), а панель
 * сохраняла первые два. Пара `created`/`overwritten` — единственное, чем
 * постфактум ловится системный перекос dry-run'а: `existing` там считает
 * непривилегированный `find`, невидимый файл попадает в «создано», и план
 * обещает «создано N, перезаписано 0» там, где факт перезаписывает живое.
 *
 * Колонки NULLABLE и БЕЗ DEFAULT намеренно: прогоны, записанные до миграции,
 * этих чисел не знают, и `0` там был бы враньём — «ничего не перезаписали»
 * вместо «неизвестно».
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

/** История, обрезанная прямо перед `excludeTag` — «состояние до миграции». */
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

describe('миграция 0032: restore_runs.files_created / files_overwritten', () => {
  let tmpDir: string | null = null;
  let sqlite: Database.Database | null = null;

  afterEach(() => {
    if (sqlite) sqlite.close();
    sqlite = null;
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  });

  function setup() {
    tmpDir = prunedMigrationsFolder('0032_v2-restore-runs-created-overwritten');
    sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });

    // Состояние до 0032: restore_runs есть (0024), новых колонок нет.
    migrate(db, { migrationsFolder: tmpDir });

    const preExistingId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO restore_runs
           (id, server_id, target_server_id, project_slug, snapshot_id, started_at, ok,
            files_restored, bytes_restored)
         VALUES (?, 'src-1', 'tgt-1', 'les-mubles', 'abc123', '2026-09-01T00:00:00Z', 1, 7, 900)`,
      )
      .run(preExistingId);

    // Полная история, включая 0032, поверх непустой таблицы.
    migrate(db, { migrationsFolder: REAL_MIGRATIONS });

    return { sqlite: sqlite!, db, preExistingId };
  }

  it('накатывается на непустую таблицу и идемпотентна', () => {
    const { db } = setup();
    expect(() => migrate(db, { migrationsFolder: REAL_MIGRATIONS })).not.toThrow();
  });

  it('старая строка получает NULL, а не 0 — «неизвестно», а не «ничего не перезаписали»', () => {
    const { sqlite, preExistingId } = setup();
    const row = sqlite
      .prepare(
        `SELECT files_created, files_overwritten, files_restored FROM restore_runs WHERE id = ?`,
      )
      .get(preExistingId) as {
      files_created: number | null;
      files_overwritten: number | null;
      files_restored: number;
    };
    expect(row.files_created).toBeNull();
    expect(row.files_overwritten).toBeNull();
    // Прежние данные строки миграция не трогает.
    expect(row.files_restored).toBe(7);
  });

  it('новая строка пишет и читает обе колонки через drizzle', () => {
    const { db } = setup();
    db.insert(schema.restoreRuns)
      .values({
        serverId: 'src-1',
        targetServerId: 'tgt-1',
        projectSlug: 'les-mubles',
        snapshotId: 'def456',
        startedAt: '2026-09-03T00:00:00Z',
        ok: true,
        filesRestored: 5,
        bytesRestored: 100,
        filesCreated: 2,
        filesOverwritten: 3,
      })
      .run();

    const row = db
      .select()
      .from(schema.restoreRuns)
      .all()
      .find((r) => r.snapshotId === 'def456');
    expect(row?.filesCreated).toBe(2);
    expect(row?.filesOverwritten).toBe(3);
  });
});
