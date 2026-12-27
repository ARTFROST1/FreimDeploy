// End-to-end: runDrill/runCheck against a REAL restic repository on local
// disk. Same approach as backup-prune.e2e.test.ts: a plain filesystem path
// as RESTIC_REPOSITORY exercises the real `restic restore`/`restic check`
// subcommands the S3 backend sits behind, via the TEST-ONLY
// `resticEnvOverride` escape hatch (backup-restic-env.ts). Skipped, loudly,
// when restic is not installed.
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from '@fd/db';
import { servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import { LocalExecutor } from '../../lib/executor/local.js';
import { runDrill, runCheck } from '../backup-drill.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';
process.env.FD_RESTIC_BIN ??= 'restic';

function which(bin: string): string | null {
  const r = spawnSync('sh', ['-c', `command -v ${bin} || true`], { encoding: 'utf8' });
  const out = r.stdout.trim();
  return out === '' ? null : out;
}
const HAS_RESTIC = which('restic') !== null;

const REPO_PASSWORD = 'e2e-drill-repository-password';

function resticRaw(repo: string, args: string[]) {
  return spawnSync('restic', ['-r', repo, ...args], {
    encoding: 'utf8',
    env: { ...process.env, RESTIC_PASSWORD: REPO_PASSWORD, TZ: 'UTC' },
    timeout: 60_000,
  });
}

/** Backs up whatever is currently at `dir` into `repo`, returns the full snapshot id. */
function backupSnapshot(repo: string, dir: string, time: string): string {
  const r = resticRaw(repo, ['backup', dir, '--time', time, '--json']);
  expect(r.status, r.stderr).toBe(0);
  const lastLine = r.stdout.trim().split('\n').pop() ?? '';
  const summary = JSON.parse(lastLine) as { snapshot_id: string; message_type: string };
  expect(summary.message_type).toBe('summary');
  return summary.snapshot_id;
}

/** A small, real, valid SQLite database — not a stub file. */
function writeValidSqliteDb(path: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  const conn = new Database(path);
  conn.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
  conn.prepare('INSERT INTO t (name) VALUES (?)').run('hello');
  conn.prepare('INSERT INTO t (name) VALUES (?)').run('world');
  conn.pragma('wal_checkpoint(TRUNCATE)');
  conn.close();
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedServer(db: DbClient, id: string): void {
  db.insert(servers).values({ id, name: id, host: '203.0.113.10', isLocal: false }).run();
}

describe.skipIf(!HAS_RESTIC)(
  'runDrill / runCheck — e2e against a real local restic repository',
  () => {
    let root: string;
    let repo: string;
    /**
     * Корень «хоста» — снимок делается с него, поэтому внутри воспроизводится
     * НАСТОЯЩАЯ раскладка снимка агента (§6.17): каталог состояния со staging
     * рядом с деревом сайтов. Без неё сужение `--include` проверить нечем:
     * плоский `source/data.db` не лежит ни под одним реальным путём.
     */
    let hostRoot: string;
    /** `<hostRoot>/var/lib/frostdeploy-backup` — то, что на живом хосте фикс. */
    let stateDir: string;
    /** Staged-копия базы: то единственное, что дрилл обязан распаковать. */
    let stagedDb: string;
    /** Дерево сайтов: объём, который дрилл распаковывать НЕ должен. */
    let sitesData: string;
    let restoreRoot: string;
    let db: DbClient;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'fd-drill-e2e-'));
      repo = join(root, 'repo');
      hostRoot = join(root, 'host');
      stateDir = join(hostRoot, 'var/lib/frostdeploy-backup');
      stagedDb = join(stateDir, 'staging/sites.A1/db/proj/shared/data/site.db');
      sitesData = join(hostRoot, 'srv/frostdeploy/proj/shared/data');
      restoreRoot = join(root, 'restore-root');
      const init = resticRaw(repo, ['init']);
      expect(init.status, init.stderr).toBe(0);

      process.env.FD_BACKUP_RESTORE_ROOT = restoreRoot;

      db = makeDb();
      seedServer(db, 'srv-1');
    });

    afterEach(() => {
      delete process.env.FD_BACKUP_RESTORE_ROOT;
      rmSync(root, { recursive: true, force: true });
    });

    it('restores a real snapshot, validates the real SQLite database, records ok=true + rto, and removes the scratch directory', async () => {
      writeValidSqliteDb(stagedDb);
      // §6.17: объём, ради которого сужение и делалось. Файл лежит ВНЕ
      // staging и намеренно битый: распакуйся он — дрилл упал бы на
      // sqlite_validate. Зелёный результат ниже и есть доказательство, что
      // дерево сайтов на диск панели больше не приезжает.
      mkdirSync(sitesData, { recursive: true });
      writeFileSync(join(sitesData, 'live.db'), 'SQLite format 3\u0000 но обрубок');
      const goodId = backupSnapshot(repo, hostRoot, '2026-08-15 02:30:00');

      const result = await runDrill(
        {
          db,
          executor: new LocalExecutor(),
          now: () => new Date('2026-08-15T12:00:00Z'),
          resticEnvOverride: { RESTIC_REPOSITORY: repo, RESTIC_PASSWORD: REPO_PASSWORD },
          agentStateDir: stateDir,
        },
        { serverId: 'srv-1', instance: 'sites', snapshotId: goodId },
      );

      expect(result.ok).toBe(true);
      expect(result.stageFailed).toBeNull();
      expect(result.rtoSeconds).toBeGreaterThanOrEqual(0);

      const rows = db.select().from(schema.restoreDrills).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        target: 'srv-1',
        snapshotId: goodId,
        ok: true,
        stageFailed: null,
      });
      expect(rows[0]!.rtoSeconds).toBeGreaterThanOrEqual(0);

      // Scratch was created under our override root and is gone afterwards —
      // no leftover directory (unencrypted restored bytes must never survive).
      expect(existsSync(restoreRoot) ? readdirSync(restoreRoot) : []).toHaveLength(0);
    }, 60_000);

    it('catches a truncated (corrupted) SQLite file in the snapshot: ok=false, stage_failed set, scratch still removed', async () => {
      const dbPath = stagedDb;
      writeValidSqliteDb(dbPath);
      // Corrupt the SAME source file in place, then back it up as a NEW,
      // separate snapshot — restic captures whatever is on disk at backup
      // time, so this snapshot really does contain a broken database, not a
      // simulated failure.
      const original = readFileSync(dbPath);
      // Keep the valid 16-byte SQLite magic header so validateSqliteFile's
      // magic check passes and the failure is caught by quick_check/page
      // structure instead — the more interesting failure mode (spec §1 item 4:
      // a magic-only check is not enough).
      writeFileSync(dbPath, original.subarray(0, Math.min(200, original.length)));
      const badId = backupSnapshot(repo, hostRoot, '2026-08-15 03:30:00');

      const result = await runDrill(
        {
          db,
          executor: new LocalExecutor(),
          now: () => new Date('2026-08-15T12:00:00Z'),
          resticEnvOverride: { RESTIC_REPOSITORY: repo, RESTIC_PASSWORD: REPO_PASSWORD },
          agentStateDir: stateDir,
        },
        { serverId: 'srv-1', instance: 'sites', snapshotId: badId },
      );

      expect(result.ok).toBe(false);
      expect(result.stageFailed).toBe('sqlite_validate');
      expect(result.details).toBeTruthy();

      const rows = db.select().from(schema.restoreDrills).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        ok: false,
        stageFailed: 'sqlite_validate',
        snapshotId: badId,
      });

      // Cleanup happens on the failure path too — this is the path with
      // unencrypted, possibly-corrupt data sitting on disk, cleanup matters
      // MORE here, not less.
      expect(existsSync(restoreRoot) ? readdirSync(restoreRoot) : []).toHaveLength(0);
    }, 60_000);

    // §6.17: сужение обязано быть громким, когда не совпало ничем. Снимок без
    // staging/ — это распакованная пустота, и молча зелёный дрилл на ней хуже,
    // чем отсутствие дрилла.
    it('снимок без staging/ — nothing_matched, а не молчаливый зелёный', async () => {
      mkdirSync(sitesData, { recursive: true });
      writeFileSync(join(sitesData, 'note.txt'), 'no staging here');
      const id = backupSnapshot(repo, hostRoot, '2026-08-15 04:30:00');

      const result = await runDrill(
        {
          db,
          executor: new LocalExecutor(),
          now: () => new Date('2026-08-15T12:00:00Z'),
          resticEnvOverride: { RESTIC_REPOSITORY: repo, RESTIC_PASSWORD: REPO_PASSWORD },
          agentStateDir: stateDir,
        },
        { serverId: 'srv-1', instance: 'sites', snapshotId: id },
      );

      expect(result.ok).toBe(false);
      expect(result.stageFailed).toBe('nothing_matched');
      expect(existsSync(restoreRoot) ? readdirSync(restoreRoot) : []).toHaveLength(0);
    }, 60_000);

    it('runCheck --read-data-subset=1/7 reports ok=true on a healthy repository', async () => {
      writeValidSqliteDb(stagedDb);
      backupSnapshot(repo, hostRoot, '2026-08-15 02:30:00');

      const result = await runCheck(
        {
          db,
          executor: new LocalExecutor(),
          resticEnvOverride: { RESTIC_REPOSITORY: repo, RESTIC_PASSWORD: REPO_PASSWORD },
        },
        { serverId: 'srv-1', instance: 'sites' },
      );

      expect(result).toEqual({ ok: true, error: null });
    }, 60_000);
  },
);

describe.skipIf(HAS_RESTIC)('runDrill / runCheck — e2e (skipped)', () => {
  it('is skipped because restic is not installed on this machine', () => {
    expect(HAS_RESTIC).toBe(false);
  });
});
