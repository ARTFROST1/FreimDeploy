// End-to-end: runPrune against a REAL restic repository on local disk.
//
// No network and no S3: a plain filesystem path as RESTIC_REPOSITORY exercises
// the same restic subcommands (`snapshots --json`, `forget --prune`) that the
// S3 backend sits behind — the same approach scripts/__tests__/backup-restic.e2e.test.ts
// takes for the AGENT side of this subsystem. `runPrune` normally resolves its
// repository from `settings` (getServerS3Creds — always an `s3:` URL in
// production); this test uses the TEST-ONLY `resticEnvOverride` escape hatch
// (see backup-prune.ts's RunPruneDeps doc) to point the same production code
// path at a local repo instead, so what is under test is the REAL listing →
// planForget → forget flow, not a re-implementation of it.
//
// Skipped, loudly, when restic is not installed — a developer's Mac may have
// none. CI installs the pinned binary (build/vendor-pins.sh).
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from '@fd/db';
import { servers, backupRuns } from '@fd/db';
import type { DbClient } from '@fd/db';
import { LocalExecutor } from '../../lib/executor/local.js';
import { runPrune } from '../backup-prune.js';
import { DEFAULT_RETENTION } from '../backup-retention.js';

// e2e-фикстуры малы и накрываются keepLast (BKP-F20) целиком; здесь
// проверяется настоящий forget против настоящего restic, поэтому правило
// «новейшие N неприкосновенны» выключаем точечно.
const GFS_ONLY = { ...DEFAULT_RETENTION, keepLast: 0 };

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';
// backup-prune.ts's resticBin() defaults to the vendored production path
// (/usr/local/lib/frostdeploy/restic); this test relies on whatever `restic`
// PATH resolves to (installed by CI via build/vendor-pins.sh, or by a
// developer locally) — the same override backup-provision.ts's
// FD_BACKUP_CONFIG_HELPER pattern uses for its own helper path in tests.
process.env.FD_RESTIC_BIN ??= 'restic';

function which(bin: string): string | null {
  const r = spawnSync('sh', ['-c', `command -v ${bin} || true`], { encoding: 'utf8' });
  const out = r.stdout.trim();
  return out === '' ? null : out;
}
const HAS_RESTIC = which('restic') !== null;

const REPO_PASSWORD = 'e2e-repository-password';

function resticRaw(repo: string, args: string[]) {
  return spawnSync('restic', ['-r', repo, ...args], {
    encoding: 'utf8',
    // TZ=UTC so `--time` below is interpreted the same way regardless of the
    // host running this test — matches planForget's own UTC-only bucketing
    // (backup-retention.ts's module doc, "TIMEZONE" section).
    env: { ...process.env, RESTIC_PASSWORD: REPO_PASSWORD, TZ: 'UTC' },
    timeout: 60_000,
  });
}

/**
 * Creates one real snapshot at an explicit time, returns its full snapshot id.
 *
 * Теги — как у боевого агента (`--tag fd --tag instance:<инстанс>`, см.
 * scripts/fd-backup). Без них e2e моделировал репозиторий, которого не бывает,
 * и prune-фильтр по слою (BKP-F12) здесь нельзя было бы проверить вообще: все
 * тесты этого файла гоняют инстанс `sites`.
 */
function backupSnapshot(repo: string, file: string, time: string): string {
  const r = resticRaw(repo, [
    'backup',
    file,
    '--time',
    time,
    '--json',
    '--tag',
    'fd',
    '--tag',
    'instance:sites',
  ]);
  expect(r.status, r.stderr).toBe(0);
  const lastLine = r.stdout.trim().split('\n').pop() ?? '';
  const summary = JSON.parse(lastLine) as { snapshot_id: string; message_type: string };
  expect(summary.message_type).toBe('summary');
  return summary.snapshot_id;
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

function insertRun(db: DbClient, serverId: string, snapshotId: string, ok: boolean): void {
  db.insert(backupRuns)
    .values({
      serverId,
      scope: 'sites',
      instance: 'sites',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      ok,
      snapshotId,
      predeploy: false,
    })
    .run();
}

describe.skipIf(!HAS_RESTIC)('runPrune — e2e against a real local restic repository', () => {
  let root: string;
  let repo: string;
  let file: string;
  let db: DbClient;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'fd-prune-e2e-'));
    repo = join(root, 'repo');
    file = join(root, 'data.txt');
    writeFileSync(file, 'hello, restic');
    const init = resticRaw(repo, ['init']);
    expect(init.status, init.stderr).toBe(0);

    db = makeDb();
    seedServer(db, 'srv-1');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps last-success + the in-window GFS snapshot, forgets the rest — verified against the real repo', async () => {
    const idNewest = backupSnapshot(repo, file, '2026-08-15 02:30:00');
    const idMid = backupSnapshot(repo, file, '2026-08-14 02:30:00');
    const idOld = backupSnapshot(repo, file, '2020-01-01 02:30:00');

    insertRun(db, 'srv-1', idNewest, true);
    insertRun(db, 'srv-1', idMid, true);
    insertRun(db, 'srv-1', idOld, false); // not last-success, not GFS-eligible (ok=false)

    const result = await runPrune(
      {
        db,
        executor: new LocalExecutor(),
        now: () => new Date('2026-08-15T12:00:00Z'),
        resticEnvOverride: { RESTIC_REPOSITORY: repo, RESTIC_PASSWORD: REPO_PASSWORD },
        policy: GFS_ONLY,
      },
      { serverId: 'srv-1', instance: 'sites' },
    );

    expect(result).toMatchObject({ ok: true, refused: false, keptCount: 2, forgottenCount: 1 });

    const after = resticRaw(repo, ['snapshots', '--json']);
    expect(after.status, after.stderr).toBe(0);
    const remaining = JSON.parse(after.stdout) as { id: string }[];
    expect(remaining.map((s) => s.id).sort()).toEqual([idMid, idNewest].sort());
  }, 60_000);

  it('SAFETY NET: refuses and leaves the real repository completely untouched when every snapshot is ok=false', async () => {
    const id1 = backupSnapshot(repo, file, '2026-08-14 02:30:00');
    const id2 = backupSnapshot(repo, file, '2026-08-13 02:30:00');
    insertRun(db, 'srv-1', id1, false);
    insertRun(db, 'srv-1', id2, false);

    const result = await runPrune(
      {
        db,
        executor: new LocalExecutor(),
        now: () => new Date('2026-08-15T12:00:00Z'),
        resticEnvOverride: { RESTIC_REPOSITORY: repo, RESTIC_PASSWORD: REPO_PASSWORD },
        policy: GFS_ONLY,
      },
      { serverId: 'srv-1', instance: 'sites' },
    );

    expect(result.ok).toBe(false);
    expect(result.refused).toBe(true);

    const after = resticRaw(repo, ['snapshots', '--json']);
    const remaining = JSON.parse(after.stdout) as { id: string }[];
    // Both snapshots are still there — the refusal happened before any
    // `restic forget` call was ever issued.
    expect(remaining.map((s) => s.id).sort()).toEqual([id1, id2].sort());
  }, 60_000);

  it('is a real no-op when nothing is forgettable — never calls restic forget at all', async () => {
    const id = backupSnapshot(repo, file, '2026-08-15 02:30:00');
    // No backup_runs row at all: "ok by restic-fact" (see backup-prune.ts's
    // buildSnapshotMetas doc) — the single snapshot is protected by
    // last-success regardless.

    const result = await runPrune(
      {
        db,
        executor: new LocalExecutor(),
        now: () => new Date('2026-08-15T12:00:00Z'),
        resticEnvOverride: { RESTIC_REPOSITORY: repo, RESTIC_PASSWORD: REPO_PASSWORD },
        policy: GFS_ONLY,
      },
      { serverId: 'srv-1', instance: 'sites' },
    );

    expect(result).toMatchObject({ ok: true, refused: false, keptCount: 1, forgottenCount: 0 });

    const after = resticRaw(repo, ['snapshots', '--json']);
    const remaining = JSON.parse(after.stdout) as { id: string }[];
    expect(remaining.map((s) => s.id)).toEqual([id]);
  }, 60_000);
});

describe.skipIf(HAS_RESTIC)('runPrune — e2e (skipped)', () => {
  it('is skipped because restic is not installed on this machine', () => {
    expect(HAS_RESTIC).toBe(false);
  });
});
