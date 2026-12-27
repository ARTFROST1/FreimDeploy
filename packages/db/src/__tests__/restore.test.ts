import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  writeFileSync,
  readFileSync,
  rmSync,
  mkdtempSync,
  copyFileSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  applyStagedRestore,
  RESTORE_SUFFIX,
  createDb,
  validateSqliteFile,
  commitRestore,
  rollbackRestore,
  PRE_RESTORE_SUFFIX,
  CANDIDATE_SUFFIX,
} from '../client';

// AUDIT T2.4 — a restore stages `<dbPath>.restore` and the NEXT boot swaps it
// in before any handle is open, instead of closing the live DB mid-request.

let tmp: string;

function makeSqliteFile(path: string, marker: string): void {
  const db = new Database(path);
  db.exec('CREATE TABLE t (v TEXT)');
  db.prepare('INSERT INTO t (v) VALUES (?)').run(marker);
  db.close();
}

/**
 * Build a WAL-mode database at `path` whose last commit is still sitting in the
 * `-wal` file, which is the ONLY state applyStagedRestore ever sees in
 * production: the restore route exits the process (code 42) without closing the
 * handle, so `data.db-wal` always holds uncheckpointed commits at that moment.
 *
 * The trick is that a clean `close()` checkpoints and deletes the WAL — so the
 * three files are copied out from under a still-open connection first. That
 * copy IS what a killed process leaves on disk; the close afterwards only
 * tidies up the scratch original.
 */
function makeSqliteFileWithWalTail(path: string, checkpointed: string, tail: string): void {
  const src = `${path}.scratch`;
  const db = new Database(src);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE t (v TEXT)');
  db.prepare('INSERT INTO t (v) VALUES (?)').run(checkpointed);
  db.pragma('wal_checkpoint(TRUNCATE)'); // `checkpointed` is now in the main file
  db.prepare('INSERT INTO t (v) VALUES (?)').run(tail); // `tail` exists only in the -wal
  for (const ext of ['', '-wal', '-shm']) {
    if (existsSync(`${src}${ext}`)) copyFileSync(`${src}${ext}`, `${path}${ext}`);
  }
  db.close();
  for (const ext of ['', '-wal', '-shm']) rmSync(`${src}${ext}`, { force: true });
}

/** Every row the database at `path` holds, WAL tail included. */
function readMarkers(path: string): string[] {
  const db = new Database(path);
  const rows = db.prepare('SELECT v FROM t ORDER BY rowid').all() as { v: string }[];
  db.close();
  return rows.map((r) => r.v);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'fd-restore-'));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('applyStagedRestore', () => {
  it('returns false and touches nothing when no staged file exists', () => {
    const dbPath = join(tmp, 'a.db');
    makeSqliteFile(dbPath, 'live');
    expect(applyStagedRestore(dbPath)).toBe(false);
    expect(existsSync(dbPath)).toBe(true);
  });

  it('swaps a valid staged DB into place and removes stale wal/shm', () => {
    const dbPath = join(tmp, 'b.db');
    makeSqliteFile(dbPath, 'live');
    // Simulate leftover WAL/SHM from the old handle.
    writeFileSync(`${dbPath}-wal`, 'stale');
    writeFileSync(`${dbPath}-shm`, 'stale');
    const staged = `${dbPath}${RESTORE_SUFFIX}`;
    makeSqliteFile(staged, 'restored');

    expect(applyStagedRestore(dbPath)).toBe(true);
    expect(existsSync(staged)).toBe(false);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);

    // The restored data must be what a fresh open reads.
    const db = new Database(dbPath);
    const row = db.prepare('SELECT v FROM t').get() as { v: string };
    db.close();
    expect(row.v).toBe('restored');
  });

  it('discards a staged file that is not valid SQLite, keeping the live DB', () => {
    const dbPath = join(tmp, 'c.db');
    makeSqliteFile(dbPath, 'live');
    const staged = `${dbPath}${RESTORE_SUFFIX}`;
    writeFileSync(staged, 'this is not a sqlite file');

    expect(applyStagedRestore(dbPath)).toBe(false);
    expect(existsSync(staged)).toBe(false); // junk cleaned up

    const db = new Database(dbPath);
    const row = db.prepare('SELECT v FROM t').get() as { v: string };
    db.close();
    expect(row.v).toBe('live'); // live DB untouched
  });

  it('createDb applies a staged restore on open', () => {
    const dbPath = join(tmp, 'd.db');
    makeSqliteFile(dbPath, 'live');
    makeSqliteFile(`${dbPath}${RESTORE_SUFFIX}`, 'restored');

    const { sqlite } = createDb(dbPath);
    const row = sqlite.prepare('SELECT v FROM t').get() as { v: string };
    sqlite.close();
    expect(row.v).toBe('restored');
    expect(existsSync(`${dbPath}${RESTORE_SUFFIX}`)).toBe(false);
  });
});

describe('validateSqliteFile', () => {
  it('accepts a real database', () => {
    const p = join(tmp, 'ok.db');
    makeSqliteFile(p, 'x');
    expect(validateSqliteFile(p)).toEqual({ ok: true });
  });

  it('rejects a zero-length file', () => {
    // PRAGMA integrity_check returns "ok" on an empty file — checking only the
    // header, or only integrity_check, would let a failed download through.
    const p = join(tmp, 'empty.db');
    writeFileSync(p, '');
    expect(validateSqliteFile(p)).toMatchObject({ ok: false });
  });

  it('rejects a truncated database that still has a valid header', () => {
    const p = join(tmp, 'cut.db');
    makeSqliteFile(p, 'x');
    const full = readFileSync(p);
    writeFileSync(p, full.subarray(0, 40)); // header intact, body gone
    expect(validateSqliteFile(p)).toMatchObject({ ok: false });
  });

  it('rejects a non-SQLite file', () => {
    const p = join(tmp, 'junk.db');
    writeFileSync(p, 'definitely not a database');
    expect(validateSqliteFile(p)).toMatchObject({ ok: false });
  });
});

describe('applyStagedRestore — validation', () => {
  it('discards a zero-length staged file and keeps the live DB', () => {
    const dbPath = join(tmp, 'e.db');
    makeSqliteFile(dbPath, 'live');
    writeFileSync(`${dbPath}${RESTORE_SUFFIX}`, '');

    expect(applyStagedRestore(dbPath)).toBe(false);

    const db = new Database(dbPath);
    const row = db.prepare('SELECT v FROM t').get() as { v: string };
    db.close();
    expect(row.v).toBe('live');
  });
});

describe('restore safety net', () => {
  it('keeps the previous database beside the restored one', () => {
    const dbPath = join(tmp, 'f.db');
    makeSqliteFile(dbPath, 'live');
    makeSqliteFile(`${dbPath}${RESTORE_SUFFIX}`, 'restored');

    expect(applyStagedRestore(dbPath)).toBe(true);
    expect(existsSync(`${dbPath}${PRE_RESTORE_SUFFIX}`)).toBe(true);
  });

  it('rollback puts the previous database back', () => {
    const dbPath = join(tmp, 'g.db');
    makeSqliteFile(dbPath, 'live');
    makeSqliteFile(`${dbPath}${RESTORE_SUFFIX}`, 'restored');
    applyStagedRestore(dbPath);

    expect(rollbackRestore(dbPath)).toBe(true);

    const db = new Database(dbPath);
    const row = db.prepare('SELECT v FROM t').get() as { v: string };
    db.close();
    expect(row.v).toBe('live');
    expect(existsSync(`${dbPath}${PRE_RESTORE_SUFFIX}`)).toBe(false);
  });

  it('rollback leaves no -wal/-shm sidecars behind, and the data is read from .pre-restore', () => {
    // Regression for a real-review finding: rollbackRestore used to do
    // `rmSync(dbPath)` then `renameSync(previous, dbPath)` — two syscalls with
    // a window where dbPath did not exist at all. A kill in that window (this
    // path runs after a failed migration, exactly where a kill is the
    // scenario to plan for) strands `.pre-restore` next to a MISSING dbPath;
    // applyStagedRestore does not recognize that state, so the next boot
    // silently creates a fresh empty database and commitRestore then deletes
    // the only real copy. `renameSync` alone atomically replaces an existing
    // destination, so the fix drops the `rmSync(dbPath)` entirely and only
    // clears the discarded restored DB's sidecars before the single rename.
    const dbPath = join(tmp, 'g2.db');
    makeSqliteFile(dbPath, 'live');
    makeSqliteFile(`${dbPath}${RESTORE_SUFFIX}`, 'restored');
    applyStagedRestore(dbPath);
    // Simulate WAL/SHM left behind by the restored DB that rollback is about
    // to discard (e.g. from opening it in WAL mode during a failed migration).
    writeFileSync(`${dbPath}-wal`, 'stale');
    writeFileSync(`${dbPath}-shm`, 'stale');

    expect(rollbackRestore(dbPath)).toBe(true);

    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);

    const db = new Database(dbPath);
    const row = db.prepare('SELECT v FROM t').get() as { v: string };
    db.close();
    expect(row.v).toBe('live'); // came back from .pre-restore, not the discarded restored DB
  });

  it('commit clears the in-flight copy (archiving it) and leaves the restore live', () => {
    const dbPath = join(tmp, 'h.db');
    makeSqliteFile(dbPath, 'live');
    makeSqliteFile(`${dbPath}${RESTORE_SUFFIX}`, 'restored');
    applyStagedRestore(dbPath);

    commitRestore(dbPath);
    // The in-flight name is what rollbackRestore keys on; once committed there
    // is nothing left to roll back.
    expect(existsSync(`${dbPath}${PRE_RESTORE_SUFFIX}`)).toBe(false);
    expect(rollbackRestore(dbPath)).toBe(false);

    const db = new Database(dbPath);
    const row = db.prepare('SELECT v FROM t').get() as { v: string };
    db.close();
    expect(row.v).toBe('restored');
  });

  it('rollback is a no-op when nothing was restored', () => {
    const dbPath = join(tmp, 'i.db');
    makeSqliteFile(dbPath, 'live');
    expect(rollbackRestore(dbPath)).toBe(false);
  });
});

describe('restore swap — sidecars belong to their own database', () => {
  /*
   * A `-wal` file is not bound to the database it was written for: SQLite
   * applies whatever frames sit next to the main file it opens. The first
   * version of applyStagedRestore moved only the main file into `.pre-restore`
   * and then DELETED the WAL that belonged to it, which meant two things at
   * once — the safety copy silently rewound to its last checkpoint (in 100% of
   * rollbacks, not as a race), and between the swap and the delete the restored
   * database sat next to the displaced one's frames.
   */

  it('preserves a commit that never reached a checkpoint', () => {
    const dbPath = join(tmp, 'wal-a.db');
    makeSqliteFileWithWalTail(dbPath, 'checkpointed', 'uncheckpointed');
    makeSqliteFile(`${dbPath}${RESTORE_SUFFIX}`, 'restored');

    expect(applyStagedRestore(dbPath)).toBe(true);
    expect(rollbackRestore(dbPath)).toBe(true);

    // Both rows, or the safety copy was never a full copy in the first place.
    expect(readMarkers(dbPath)).toEqual(['checkpointed', 'uncheckpointed']);
  });

  it('leaves no sidecar of the displaced database beside the restored one', () => {
    const dbPath = join(tmp, 'wal-b.db');
    makeSqliteFileWithWalTail(dbPath, 'checkpointed', 'uncheckpointed');
    makeSqliteFile(`${dbPath}${RESTORE_SUFFIX}`, 'restored');

    expect(applyStagedRestore(dbPath)).toBe(true);

    // The restored database stands alone...
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
    // ...and the displaced one still owns its frames.
    expect(existsSync(`${dbPath}${PRE_RESTORE_SUFFIX}-wal`)).toBe(true);
  });

  it('commit leaves nothing under the in-flight name and archives a whole database', () => {
    const dbPath = join(tmp, 'wal-c.db');
    makeSqliteFileWithWalTail(dbPath, 'checkpointed', 'uncheckpointed');
    makeSqliteFile(`${dbPath}${RESTORE_SUFFIX}`, 'restored');

    applyStagedRestore(dbPath);
    const { archived } = commitRestore(dbPath);

    // The in-flight name is the "unresolved swap" flag; a sidecar left under it
    // would both lie about the state and be deleted as an orphan later.
    for (const ext of ['', '-wal', '-shm']) {
      expect(existsSync(`${dbPath}${PRE_RESTORE_SUFFIX}${ext}`)).toBe(false);
    }
    expect(archived).not.toBeNull();
    // The archive is a whole database, uncheckpointed tail included — which it
    // only is if the sidecars travelled with it through BOTH renames.
    expect(readMarkers(archived as string)).toEqual(['checkpointed', 'uncheckpointed']);
  });
});

describe('displaced databases — archive, not deletion', () => {
  /*
   * Automatic rollback only fires when `runMigrations` throws, and the two ways
   * a restore hurts most are silent: a snapshot from a NEWER panel version
   * (drizzle applies nothing when the database is ahead of its journal) and a
   * restore onto a host with a different ENCRYPTION_KEY (perfect schema, every
   * encrypted column noise). Deleting the displaced database on commit assumed
   * failure always announces itself.
   */

  it('archives under the timestamped name the spec asks for', () => {
    const dbPath = join(tmp, 'arch-a.db');
    makeSqliteFile(dbPath, 'live');
    makeSqliteFile(`${dbPath}${RESTORE_SUFFIX}`, 'restored');
    applyStagedRestore(dbPath);

    const { archived, kept } = commitRestore(dbPath);

    expect(archived).toMatch(/\.pre-restore-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}/);
    expect(kept).toEqual([archived]);
    expect(readMarkers(archived as string)).toEqual(['live']);
  });

  it('keeps the two most recent archives and sweeps the rest, orphaned sidecars included', () => {
    const dbPath = join(tmp, 'arch-b.db');
    makeSqliteFile(dbPath, 'live');
    for (const stamp of ['2026-08-01T00-00-00', '2026-08-02T00-00-00', '2026-08-03T00-00-00']) {
      writeFileSync(`${dbPath}${PRE_RESTORE_SUFFIX}-${stamp}`, 'archived');
      writeFileSync(`${dbPath}${PRE_RESTORE_SUFFIX}-${stamp}-wal`, '');
    }
    // A sidecar whose main file is gone: a kill mid-rollback can strand a pair.
    writeFileSync(`${dbPath}${PRE_RESTORE_SUFFIX}-2026-07-01T00-00-00-shm`, '');

    const { archived, kept } = commitRestore(dbPath);

    expect(archived).toBeNull(); // no swap was in flight
    expect(kept).toHaveLength(2);
    expect(
      readdirSync(tmp)
        .filter((f) => f.includes(PRE_RESTORE_SUFFIX))
        .sort(),
    ).toEqual([
      'arch-b.db.pre-restore-2026-08-02T00-00-00',
      'arch-b.db.pre-restore-2026-08-02T00-00-00-wal',
      'arch-b.db.pre-restore-2026-08-03T00-00-00',
      'arch-b.db.pre-restore-2026-08-03T00-00-00-wal',
    ]);
  });

  it('never rolls back an archived copy — only an unresolved swap', () => {
    // The reason the in-flight copy keeps a name of its own. If rollback keyed
    // on "any .pre-restore-* on disk", a migration failing months later for an
    // unrelated reason — a bad migration shipped in an update — would silently
    // revert the panel to a months-old database. Loud crash beats quiet
    // time travel.
    const dbPath = join(tmp, 'arch-c.db');
    makeSqliteFile(dbPath, 'live');
    makeSqliteFile(`${dbPath}${PRE_RESTORE_SUFFIX}-2026-08-01T00-00-00`, 'ancient');

    expect(rollbackRestore(dbPath)).toBe(false);
    expect(readMarkers(dbPath)).toEqual(['live']);
  });

  it('sweeps in-flight sidecars orphaned by an interrupted rollback, never counting them as archives', () => {
    // rollbackRestore moves the main file first, then -wal, then -shm. A kill
    // between those leaves `data.db.pre-restore-wal` with no main file — and
    // that name shares the archive prefix exactly, so a prefix-only sweep
    // would have taken it for an archived database and given it a keep slot.
    const dbPath = join(tmp, 'arch-d.db');
    makeSqliteFile(dbPath, 'live');
    writeFileSync(`${dbPath}${PRE_RESTORE_SUFFIX}-wal`, 'orphan');
    writeFileSync(`${dbPath}${PRE_RESTORE_SUFFIX}-2026-08-01T00-00-00`, 'archived');

    const { archived, kept } = commitRestore(dbPath);

    expect(archived).toBeNull();
    expect(kept).toEqual([`${dbPath}${PRE_RESTORE_SUFFIX}-2026-08-01T00-00-00`]);
    expect(existsSync(`${dbPath}${PRE_RESTORE_SUFFIX}-wal`)).toBe(false);
  });
});

describe('applyStagedRestore — orphaned restore candidate', () => {
  // s3-backup-service.ts validates a restore by writing plaintext to
  // `<dbPath>.candidate` before renaming it to RESTORE_SUFFIX, cleaning the
  // candidate up in its own `finally`. A process killed (OOM, kill -9, host
  // crash) between the write and that `finally` leaves the candidate behind
  // forever, because applyStagedRestore only ever looked at RESTORE_SUFFIX.
  // The candidate was never validated as an active restore, so it carries no
  // value — sweep it unconditionally, like stale -wal/-shm.
  //
  // CANDIDATE_SUFFIX, not the literal: writing '.candidate' by hand here and in
  // the writer is how the two quietly stop matching.
  it('removes a leftover .candidate file when no restore is staged', () => {
    const dbPath = join(tmp, 'orphan-a.db');
    makeSqliteFile(dbPath, 'live');
    writeFileSync(`${dbPath}${CANDIDATE_SUFFIX}`, 'leftover from a killed restore writer');

    expect(applyStagedRestore(dbPath)).toBe(false);
    expect(existsSync(`${dbPath}${CANDIDATE_SUFFIX}`)).toBe(false);

    const db = new Database(dbPath);
    const row = db.prepare('SELECT v FROM t').get() as { v: string };
    db.close();
    expect(row.v).toBe('live'); // live DB untouched
  });

  it('removes a leftover .candidate file even when a restore is applied', () => {
    const dbPath = join(tmp, 'orphan-b.db');
    makeSqliteFile(dbPath, 'live');
    makeSqliteFile(`${dbPath}${RESTORE_SUFFIX}`, 'restored');
    writeFileSync(`${dbPath}${CANDIDATE_SUFFIX}`, 'leftover from a killed restore writer');

    expect(applyStagedRestore(dbPath)).toBe(true);
    expect(existsSync(`${dbPath}${CANDIDATE_SUFFIX}`)).toBe(false);
  });

  it('sweeps the candidate and staged files WITH their sidecars', () => {
    // validateSqliteFile opens both of them read-only, and a WAL database
    // cannot be opened without SQLite creating -wal/-shm that a read-only
    // connection is then unable to remove. So the boot that swaps a restore in
    // is exactly the boot that has to take those out; otherwise the data
    // directory keeps `data.db.candidate-wal`, `data.db.candidate-shm`,
    // `data.db.restore-wal` and `data.db.restore-shm` forever.
    const dbPath = join(tmp, 'orphan-c.db');
    makeSqliteFile(dbPath, 'live');
    makeSqliteFile(`${dbPath}${RESTORE_SUFFIX}`, 'restored');
    for (const ext of ['', '-wal', '-shm']) {
      writeFileSync(`${dbPath}${CANDIDATE_SUFFIX}${ext}`, '');
      if (ext) writeFileSync(`${dbPath}${RESTORE_SUFFIX}${ext}`, '');
    }

    expect(applyStagedRestore(dbPath)).toBe(true);

    const leftovers = readdirSync(tmp).filter(
      (f) => f.includes(CANDIDATE_SUFFIX) || f.includes(RESTORE_SUFFIX),
    );
    expect(leftovers).toEqual([]);
  });

  it('sweeps staged sidecars orphaned by a kill just after the swap', () => {
    // Self-review catch: applyStagedRestore renames `.restore` onto dbPath and
    // only then drops `.restore-wal`/`-shm`. A kill in between leaves those two
    // with no `.restore` beside them — and the next boot returns early at
    // `if (!existsSync(staged))`, so without a sweep BEFORE that return they
    // would sit next to a live panel forever, reading as "restore in progress".
    const dbPath = join(tmp, 'orphan-e.db');
    makeSqliteFile(dbPath, 'live');
    for (const ext of ['-wal', '-shm']) writeFileSync(`${dbPath}${RESTORE_SUFFIX}${ext}`, '');

    expect(applyStagedRestore(dbPath)).toBe(false);
    expect(readdirSync(tmp).filter((f) => f.includes(RESTORE_SUFFIX))).toEqual([]);
  });

  it('sweeps the staged file WITH its sidecars when the staged file is rejected', () => {
    const dbPath = join(tmp, 'orphan-d.db');
    makeSqliteFile(dbPath, 'live');
    writeFileSync(`${dbPath}${RESTORE_SUFFIX}`, 'this is not a sqlite file');
    for (const ext of ['-wal', '-shm']) writeFileSync(`${dbPath}${RESTORE_SUFFIX}${ext}`, '');

    expect(applyStagedRestore(dbPath)).toBe(false);
    expect(readdirSync(tmp).filter((f) => f.includes(RESTORE_SUFFIX))).toEqual([]);
  });
});
