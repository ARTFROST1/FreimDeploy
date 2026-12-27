import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { jobs, restoreRuns } from '@fd/db';
import type { DbClient } from '@fd/db';
import { claimNextJob, completeJob } from '../../queue/job-queue.js';
import { enqueueRestore, runRestoreJob } from '../backup-restore.js';

/**
 * Stage 7b, task 4 (docs/superpowers/plans/2026-08-16-backups-stage7b-restore.md):
 * the `restore` job type. NAMED DECISION confirmed here: the job's serverId
 * is the TARGET server — a deploy on the target must not run concurrently
 * with a restore writing into the same tree, while READING the source
 * server's bucket needs no lock at all (restic repository locking covers
 * that side). claimNextJob's per-server exclusion is type-blind
 * (job-queue.ts), so (deploy, restore) serialize exactly like
 * (deploy, backup) — confirmed for this pair, not re-derived.
 */

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedServer(db: DbClient, id: string): void {
  db.insert(schema.servers).values({ id, name: id, host: '203.0.113.10' }).run();
}

let db: DbClient;

beforeEach(() => {
  db = makeDb();
  seedServer(db, 'src-1');
  seedServer(db, 'tgt-1');
});

const TARGET = {
  sourceServerId: 'src-1',
  targetServerId: 'tgt-1',
  projectSlug: 'les-mubles',
  snapshotId: 'abc123',
};

describe('enqueueRestore', () => {
  it('creates a restore job keyed to the TARGET server with the full payload', () => {
    const { jobId } = enqueueRestore(db, TARGET);
    const row = db.select().from(jobs).all()[0]!;
    expect(row.id).toBe(jobId);
    expect(row.type).toBe('restore');
    expect(row.serverId).toBe('tgt-1');
    expect(JSON.parse(row.payload)).toMatchObject(TARGET);
  });

  it('rejects a malformed target before touching the queue', () => {
    expect(() => enqueueRestore(db, { ...TARGET, projectSlug: '../etc' })).toThrow();
    expect(db.select().from(jobs).all()).toHaveLength(0);
  });
});

describe('queue invariant: deploy and restore jobs of the target server serialize', () => {
  it('a queued restore cannot be claimed while a deploy on the target is running', () => {
    db.insert(jobs)
      .values({ type: 'deploy', serverId: 'tgt-1', payload: '{}', status: 'queued' })
      .run();
    enqueueRestore(db, TARGET);

    const first = claimNextJob(db);
    expect(first?.type).toBe('deploy');
    expect(claimNextJob(db)).toBeNull();

    completeJob(db, first!.id);
    expect(claimNextJob(db)?.type).toBe('restore');
  });

  it('a restore of one target does not block work on the SOURCE server', () => {
    enqueueRestore(db, TARGET);
    db.insert(jobs)
      .values({ type: 'deploy', serverId: 'src-1', payload: '{}', status: 'queued' })
      .run();

    const first = claimNextJob(db);
    expect(first?.type).toBe('restore');
    const second = claimNextJob(db);
    expect(second?.type).toBe('deploy');
  });
});

describe('runRestoreJob', () => {
  it('throws on failure so the queue records jobs.status=failed', async () => {
    const { jobId } = enqueueRestore(db, TARGET);
    const job = claimNextJob(db)!;
    expect(job.id).toBe(jobId);

    // No restic env configured for src-1 → runRestore reports not_configured;
    // the job wrapper must surface that as a THROW (job-queue marks failed).
    await expect(
      runRestoreJob({ db, resolvePrivateKey: async () => 'unused' }, job),
    ).rejects.toThrow(/not_configured|no repo password|not configured/i);

    // The failed attempt is still recorded in restore_runs.
    const runs = db.select().from(restoreRuns).all();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.ok).toBe(false);
  });
});
