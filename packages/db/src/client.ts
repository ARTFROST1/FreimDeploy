import {
  existsSync,
  renameSync,
  rmSync,
  readSync,
  openSync,
  closeSync,
  statSync,
  readdirSync,
} from 'node:fs';
import { resolve, join, dirname, basename } from 'node:path';
import Database, { type Database as SqliteDatabase } from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
// Тот же читатель, которым пользуется сам мигратор: гейт версии схемы обязан
// считать хэши ровно так же, иначе он сверял бы не то (§6.5).
import { readMigrationFiles } from 'drizzle-orm/migrator';
import * as schema from './schema/index';

/** Suffix of the file a restore stages next to the live DB (see s3-backup). */
export const RESTORE_SUFFIX = '.restore';

/**
 * The database displaced by a restore. It lives through two states, and which
 * name it wears IS the state:
 *
 *  - `<dbPath>.pre-restore` — in flight. A swap has happened and nothing has
 *    yet decided whether it was a good idea. Exactly one can exist. Its
 *    presence is the whole precondition for `rollbackRestore`, so a kill
 *    anywhere between the swap and the verdict simply leaves the next boot to
 *    reach the same verdict again.
 *  - `<dbPath>.pre-restore-<ts>` — archived. `commitRestore` renames it here
 *    once migrations have passed against the restored data. This is the form
 *    spec §13.3 asks for, and PRE_RESTORE_KEEP of them are retained.
 *
 * Without any copy at all, `renameSync` destroyed the only database before
 * anything had validated its replacement, and a migration that throws on
 * restored data left a crash-looping panel with nothing to go back to.
 *
 * The archive exists because automatic rollback only fires when
 * `runMigrations` THROWS — and the two ways a restore hurts most do not throw
 * at all:
 *  - a snapshot from a NEWER panel version. Drizzle applies nothing when the
 *    database is ahead of its journal, so migrations pass in silence and old
 *    code starts working against a schema from the future.
 *  - a restore onto a host with a different ENCRYPTION_KEY. The schema is
 *    flawless; every encrypted column is noise.
 * A real gate for both needs a manifest and belongs to stage 2. Keeping the
 * displaced databases costs nothing and buys the operator a way back until
 * then, which is why `commitRestore` means "record the success and tidy up all
 * but the last two", not "delete the safety net".
 */
export const PRE_RESTORE_SUFFIX = '.pre-restore';

/** How many archived copies of displaced databases survive a commit. */
export const PRE_RESTORE_KEEP = 2;

/**
 * Suffix of the scratch file the S3 restore writer validates a download into
 * before renaming it to RESTORE_SUFFIX (see s3-backup-service.ts). It is
 * cleaned up in that writer's own `finally`, but a process killed (OOM,
 * kill -9, host crash) between the write and that cleanup leaves it behind
 * forever — applyStagedRestore only ever looked at RESTORE_SUFFIX. The
 * candidate was never validated as an active restore, so it carries no value
 * either way; it is swept unconditionally below.
 *
 * Exported because the writer on the other side of this contract has to build
 * the exact same name: while the literal `.candidate` lived in both files, a
 * rename on either side would have silently switched the sweep off.
 */
export const CANDIDATE_SUFFIX = '.candidate';

const SQLITE_MAGIC = Buffer.from('SQLite format 3');

/**
 * A `-wal` file is NOT bound to the database it was written for. SQLite applies
 * whatever frames sit next to the main file it opens, so two rules hold for
 * every rename below:
 *
 *  1. sidecars travel with their own database, or its uncommitted tail is lost;
 *  2. a freshly renamed database must never be left beside a stranger's frames,
 *     or SQLite silently merges two databases (reproduced: `integrity_check`
 *     reporting `Rowid ... out of order`).
 *
 * Nothing here is atomic across files, so the ORDER is the whole design: pick
 * the sequence whose every intermediate state is one of "complete", "missing
 * only its own tail", or "no sidecars at all" — and never "paired with someone
 * else's". `-shm` is the safest file to be missing at any instant: it is a pure
 * cache of the `-wal` and SQLite rebuilds it on open.
 */
const SIDECARS = ['-wal', '-shm'] as const;

/** Delete a database's sidecars. Used only where the database itself is being
 *  discarded, or where the main file is already known to be gone. */
function dropSidecars(path: string): void {
  for (const ext of SIDECARS) rmSync(`${path}${ext}`, { force: true });
}

/**
 * Move a database OUT of the live path: `-shm` first, then `-wal`, then the
 * main file. A kill at any point leaves the live path holding a database that
 * is either whole, or missing only its own tail — and by the time the main file
 * moves, both of its sidecars are already waiting at the destination.
 */
function moveDatabaseAside(from: string, to: string): void {
  for (const ext of ['-shm', '-wal'] as const) {
    if (existsSync(`${from}${ext}`)) renameSync(`${from}${ext}`, `${to}${ext}`);
  }
  renameSync(from, to);
}

/**
 * Move a database INTO the live path: main file first (renameSync replaces an
 * existing destination atomically on POSIX, so the destination is never
 * momentarily absent), then `-wal`, then `-shm`. The reverse order would put
 * this database's frames beside the one still being discarded — rule 2.
 */
function moveDatabaseIntoPlace(from: string, to: string): void {
  renameSync(from, to);
  for (const ext of ['-wal', '-shm'] as const) {
    if (existsSync(`${from}${ext}`)) renameSync(`${from}${ext}`, `${to}${ext}`);
  }
}

/** Name to archive the in-flight copy under: `<dbPath>.pre-restore-<ts>`. */
function newArchivePath(dbPath: string): string {
  const iso = new Date().toISOString().replace(/[:.]/g, '-');
  const stem = `${dbPath}${PRE_RESTORE_SUFFIX}-`;
  const seconds = `${stem}${iso.slice(0, 19)}`;
  // Two commits inside one second would otherwise overwrite the archive just
  // made. Millisecond precision extends the same string, so it still sorts last.
  return existsSync(seconds) ? `${stem}${iso.slice(0, 23)}` : seconds;
}

/**
 * Every file belonging to an ARCHIVED copy, sidecars included.
 *
 * The digit test is load-bearing, not decoration: the in-flight copy's own
 * sidecars are named `<dbPath>.pre-restore-wal` / `-shm`, which share the
 * archive prefix exactly. A stamp always starts with a digit and `wal`/`shm`
 * never do, so this is what stops the pruning below from deleting the WAL of
 * the copy a rollback may still need.
 */
function preRestoreArchiveFiles(dbPath: string): string[] {
  const dir = dirname(dbPath);
  const prefix = `${basename(dbPath)}${PRE_RESTORE_SUFFIX}-`;
  try {
    return readdirSync(dir)
      .filter((n) => n.startsWith(prefix) && /^\d/.test(n.slice(prefix.length)))
      .map((n) => join(dir, n));
  } catch {
    return [];
  }
}

/**
 * Archived databases, newest first. Main files only: the stamp is ISO-8601, so
 * a plain lexicographic sort is chronological.
 */
function preRestoreArchives(dbPath: string): string[] {
  return preRestoreArchiveFiles(dbPath)
    .filter((p) => !p.endsWith('-wal') && !p.endsWith('-shm'))
    .sort()
    .reverse();
}

/**
 * Is this file a usable SQLite database?
 *
 * Three checks, because each alone lets a real failure through:
 *  - a zero-length file passes PRAGMA integrity_check with "ok" (verified);
 *  - a truncated download keeps a valid "SQLite format 3" header;
 *  - a header check alone says nothing about the pages behind it.
 *
 * quick_check, not integrity_check: ~11x cheaper (84ms vs 881ms on 124MB) and
 * it catches structural damage. The expensive full check belongs in the restore
 * drill, not in the boot path.
 */
export function validateSqliteFile(path: string): { ok: true } | { ok: false; reason: string } {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return { ok: false, reason: 'file is unreadable' };
  }
  if (size === 0) return { ok: false, reason: 'file is empty' };

  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(16);
    readSync(fd, buf, 0, 16, 0);
    if (!buf.subarray(0, 15).equals(SQLITE_MAGIC)) {
      return { ok: false, reason: 'not a SQLite file' };
    }
  } catch {
    return { ok: false, reason: 'file is unreadable' };
  } finally {
    if (fd !== null) closeSync(fd);
  }

  let probe: SqliteDatabase | null = null;
  try {
    probe = new Database(path, { readonly: true, fileMustExist: true });
    const check = probe.pragma('quick_check', { simple: true });
    if (check !== 'ok') return { ok: false, reason: `quick_check: ${String(check)}` };
    const pages = probe.pragma('page_count', { simple: true });
    if (typeof pages !== 'number' || pages <= 0) {
      return { ok: false, reason: 'database has no pages' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'unreadable database' };
  } finally {
    probe?.close();
  }
}

/**
 * Apply a staged restore, if one exists, BEFORE the DB is opened. A restore
 * writes the decrypted backup to `<dbPath>.restore` and asks the process to
 * exit; on the next boot (no handle open) we swap it into place. This avoids
 * closing the live handle under in-flight requests (AUDIT T2.4). A staged file
 * that isn't valid SQLite is discarded.
 *
 * The database it displaces is kept as `<dbPath>.pre-restore` rather than
 * overwritten outright — see `commitRestore`/`rollbackRestore`, which the
 * caller uses once migrations have (or have not) succeeded against it.
 *
 * That copy takes its WAL/SHM with it. The route that stages a restore exits
 * via `process.exit(42)` WITHOUT closing the handle, so `data.db-wal` always
 * holds uncheckpointed commits when this runs; deleting it here (as the first
 * version did) rewound the safety copy to its last checkpoint on every single
 * rollback. See the SIDECARS note for the ordering rules.
 */
export function applyStagedRestore(dbPath: string): boolean {
  // Runs on every boot regardless of whether a restore is staged: an orphaned
  // restore candidate (see CANDIDATE_SUFFIX) can exist with no `.restore` file
  // at all, if the writer was killed before it even got that far. Its sidecars
  // go with it — validateSqliteFile opens the candidate, and a read-only
  // connection to a WAL database cannot remove the -wal/-shm it had to create.
  const candidate = `${dbPath}${CANDIDATE_SUFFIX}`;
  rmSync(candidate, { force: true });
  dropSidecars(candidate);

  const staged = `${dbPath}${RESTORE_SUFFIX}`;
  // The staged file's sidecars are swept here as well as after the swap below,
  // and the two are not redundant. A kill between `renameSync(staged, dbPath)`
  // and that later sweep leaves `data.db.restore-wal`/`-shm` with no `.restore`
  // beside them, and the early return one line down would never reach the
  // sweep that removes them — so they would sit next to a live panel forever,
  // reading as "a restore is in progress". This pass catches those; the later
  // one catches the pair validateSqliteFile is about to create.
  dropSidecars(staged);
  if (!existsSync(staged)) return false;
  const verdict = validateSqliteFile(staged);
  if (!verdict.ok) {
    console.error(`[restore] discarding staged backup: ${verdict.reason}`);
    rmSync(staged, { force: true });
    dropSidecars(staged);
    return false;
  }
  if (existsSync(dbPath)) {
    moveDatabaseAside(dbPath, `${dbPath}${PRE_RESTORE_SUFFIX}`);
  } else {
    // Nothing to displace, so any sidecar lying here belongs to a database that
    // is already gone and can only mislead the open that follows.
    dropSidecars(dbPath);
  }
  // By now the live path holds no sidecars at all, so the restored database
  // cannot land beside a stranger's frames.
  renameSync(staged, dbPath);
  // `<dbPath>.restore-wal` is NOT `<dbPath>-wal`, so these never endangered the
  // database — but leaving `data.db.restore-shm` next to a live panel reads as
  // "a restore is in progress", which is a lie told mid-incident.
  dropSidecars(staged);
  return true;
}

/**
 * The restored database opened and migrated: settle the swap.
 *
 * Two things, in this order. First the in-flight `.pre-restore` copy is
 * ARCHIVED under its timestamped name — that rename is what makes the swap
 * final, because `rollbackRestore` keys on the in-flight name alone and stops
 * finding anything the moment this returns. Then all but the
 * PRE_RESTORE_KEEP newest archives are removed.
 *
 * Deleting the displaced database outright, which is what this used to do,
 * assumed a failed restore always announces itself by throwing. It does not:
 * see PRE_RESTORE_SUFFIX for the two silent cases this archive answers.
 *
 * Runs on every boot, restore or not, so old archives age out on their own.
 * Sidecars whose main file is gone belong to no surviving archive and go with
 * the rest.
 *
 * `archived` is the copy this call made final, or null if no swap was pending —
 * the caller uses it to decide whether the operator needs to be told anything.
 */
export function commitRestore(dbPath: string): { archived: string | null; kept: string[] } {
  const inflight = `${dbPath}${PRE_RESTORE_SUFFIX}`;
  let archived: string | null = null;
  if (existsSync(inflight)) {
    archived = newArchivePath(dbPath);
    moveDatabaseAside(inflight, archived);
  } else {
    // No unresolved swap, so a sidecar under the in-flight name is orphaned:
    // rollbackRestore moves the main file first, and a kill before it gets to
    // the sidecars strands exactly this pair. They share the archive prefix,
    // so leaving them would also confuse the sweep below.
    dropSidecars(inflight);
  }

  const kept = preRestoreArchives(dbPath).slice(0, PRE_RESTORE_KEEP);
  const keptSet = new Set(kept);
  for (const file of preRestoreArchiveFiles(dbPath)) {
    if (!keptSet.has(file.replace(/-(wal|shm)$/, ''))) rmSync(file, { force: true });
  }
  return { archived, kept };
}

/**
 * Put the most recent displaced database back. Returns false when there is
 * nothing to roll back (i.e. no restore has ever run here).
 *
 * The caller MUST close its handle first: the open descriptor keeps pointing at
 * the replaced inode, so anything written through it after the rollback is lost.
 *
 * Sidecars are dropped BEFORE the rename, not after, and there is no separate
 * `rmSync(dbPath)` at all — `renameSync` atomically replaces an existing
 * destination on POSIX, so the deleting version left a window where `dbPath`
 * pointed at nothing. A kill in that window (this runs on the failed-migration
 * path, right where a kill is exactly the scenario to plan for) would strand
 * `.pre-restore` next to a MISSING dbPath: the next boot's `applyStagedRestore`
 * only recognizes RESTORE_SUFFIX/CANDIDATE_SUFFIX, not a missing dbPath with a
 * bystanding `.pre-restore`, so it would `createDb` a fresh empty database and
 * sail through migrations with nothing to conflict with — an empty panel that
 * says nothing (today `commitRestore` would at least archive the real data
 * rather than delete it, so it is recoverable by hand; it was not always).
 * With sidecars-then-rename, a kill mid-function instead leaves `dbPath` still
 * holding the (discarded) restored database intact minus its WAL tail, and
 * `.pre-restore` untouched — the next boot fails the same migration and retries
 * the same rollback until it completes. Convergent, not just less bad.
 *
 * The safety copy's OWN sidecars come back with it (see moveDatabaseIntoPlace):
 * dropping them here would hand back a database rewound to its last checkpoint.
 */
export function rollbackRestore(dbPath: string): boolean {
  const previous = `${dbPath}${PRE_RESTORE_SUFFIX}`;
  if (!existsSync(previous)) return false;
  // Frames of the restored database being discarded — they must not survive to
  // be applied to the one coming back.
  dropSidecars(dbPath);
  moveDatabaseIntoPlace(previous, dbPath);
  return true;
}

export function createDb(dbPath: string): {
  db: BetterSQLite3Database<typeof schema>;
  sqlite: SqliteDatabase;
} {
  applyStagedRestore(dbPath);

  const sqlite = new Database(dbPath);

  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('cache_size = -20000');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('temp_store = MEMORY');
  sqlite.pragma('wal_autocheckpoint = 1000');

  const db = drizzle(sqlite, { schema });

  return { db, sqlite };
}

export type DbClient = ReturnType<typeof createDb>['db'];

/**
 * Apply any pending migrations. Called on server boot so a fresh install (empty
 * DB) and every update (new migrations pulled) reach the current schema without
 * a manual `pnpm db:migrate` step — the installer never ran migrations, which
 * left a fresh install with an empty, unusable DB. Idempotent: a DB already at
 * the latest version is a no-op. The migrations folder ships beside this module
 * (packages/db/src/migrations), resolvable both under tsx and a bundle.
 */
/**
 * Приговор гейта версии схемы (§6.5).
 *
 * `ahead` — снимок СВЕЖЕЕ этой панели: его голова миграций не встречается в
 * наборе, который панель умеет применять. Именно этот случай drizzle проходит
 * МОЛЧА (он не откатывает и не жалуется — просто не применяет ничего), и
 * автооткат `index.ts` его не ловит, потому что `runMigrations` не бросает.
 * Панель поднимается на схеме из будущего, читает колонки, которых её код не
 * знает, и «восстановление удалось» — до первого запроса, который упадёт.
 */
export type SchemaVerdict =
  | { ok: true; head: string | null }
  | { ok: false; reason: 'ahead'; head: string; message: string }
  | { ok: false; reason: 'unreadable'; message: string };

/**
 * Сверяет голову миграций базы-КАНДИДАТА с набором, который знает эта панель.
 *
 * Данных для гейта хватало давно — `snapshot-manifest.ts` считает
 * `migrations_head`/`user_version` в манифест с этапа 2, — но ни один путь
 * восстановления их не читал. Здесь мы не полагаемся и на манифест: голова
 * лежит в самой базе (`__drizzle_migrations`), а манифест есть не у каждого
 * пути (у панельного S3-бэкапа его нет вовсе).
 *
 * Сравнение по ХЭШУ, а не по количеству применённых миграций: две ветки,
 * занявшие один номер (так уже выходило с `0025`), дают одинаковое количество
 * и разную историю.
 *
 * База БЕЗ `__drizzle_migrations` — не отказ: так выглядит совсем старый
 * снимок, который просто прогонит всю историю с нуля.
 */
export function checkRestoreSchema(candidatePath: string): SchemaVerdict {
  let head: string | null = null;
  try {
    const db = new Database(candidatePath, { readonly: true, fileMustExist: true });
    try {
      const hasTable = db
        .prepare(
          `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'`,
        )
        .get();
      if (!hasTable) return { ok: true, head: null };
      const row = db
        .prepare('SELECT hash FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1')
        .get() as { hash: string } | undefined;
      head = row?.hash ?? null;
    } finally {
      db.close();
    }
  } catch (err) {
    return {
      ok: false,
      reason: 'unreadable',
      message: `не удалось прочитать историю миграций кандидата: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
  if (head === null) return { ok: true, head: null };

  const known = new Set(
    readMigrationFiles({ migrationsFolder: migrationsFolder() }).map((m) => m.hash),
  );
  if (known.has(head)) return { ok: true, head };

  return {
    ok: false,
    reason: 'ahead',
    head,
    message:
      'снимок сделан ПАНЕЛЬЮ НОВЕЕ этой: его последняя миграция неизвестна установленной версии. ' +
      'Восстановление прошло бы молча — drizzle не применяет ничего к базе, которая впереди журнала, ' +
      'и панель поднялась бы на схеме из будущего. Обновите панель до версии не ниже той, что делала снимок, ' +
      'и повторите восстановление.',
  };
}

export function runMigrations(db: BetterSQLite3Database<typeof schema>): void {
  migrate(db, { migrationsFolder: migrationsFolder() });
}

/**
 * Find the migrations folder from wherever this module happens to be bundled.
 *
 * The old one-liner resolved `migrations` against this module's own directory.
 * That is correct for the panel bundle (`current/server.js` → `current/migrations`)
 * and WRONG for every CLI tool, which esbuild emits into `current/tools/` — so
 * they looked for `current/tools/migrations` and died with
 * `Can't find meta/_journal.json file`.
 *
 * Which meant `frostdeploy reset-password` — the documented way back in when you
 * are locked out of the panel — did not work at all, on every tarball install.
 * It failed silently in the sense that matters: nobody runs it until the day
 * they are already locked out. Confirmed broken on the live host before this fix.
 *
 * Checking candidates (and naming them on failure) instead of assuming a layout
 * means adding a tool cannot quietly reintroduce this.
 */
function migrationsFolder(): string {
  const candidates = [
    resolve(import.meta.dirname, 'migrations'), // panel bundle root / tsx
    resolve(import.meta.dirname, '..', 'migrations'), // bundled tools/
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'meta', '_journal.json'))) return dir;
  }
  throw new Error(
    `Migrations folder not found. Looked in:\n  ${candidates.join('\n  ')}\n` +
      `This usually means the release tarball is incomplete.`,
  );
}
