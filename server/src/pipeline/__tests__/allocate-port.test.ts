/**
 * allocatePort (Phase 2 Task 6, spec §6.3): occupancy is now services.port ∪
 * projects.port (kept until the Phase 4 cleanup, guards pre-backfill rows) ∪
 * listening ports (ss/netstat) ∪ a caller-managed `reserved` set. The
 * function must NOT mutate `reserved` itself — the caller adds the port it
 * got back before the next call in the same loop.
 */
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects, services } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Executor, ExecResult } from '../../lib/executor/index.js';
import { allocatePort } from '../deploy-pipeline.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

function createDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

/** Executor stub whose execShell always answers with the given `ss` output. */
function stubExecutor(ssOutput = ''): Executor {
  return {
    target: 'test',
    async exec(): Promise<ExecResult> {
      throw new Error('exec not used by allocatePort');
    },
    async execShell(): Promise<ExecResult> {
      return { stdout: ssOutput, stderr: '', exitCode: 0 };
    },
    async writeFile(): Promise<void> {
      throw new Error('writeFile not used by allocatePort');
    },
    async readFile(): Promise<string> {
      throw new Error('readFile not used by allocatePort');
    },
    async fileExists(): Promise<boolean> {
      throw new Error('fileExists not used by allocatePort');
    },
  };
}

function insertServer(db: DbClient, id: string): void {
  db.insert(servers)
    .values({
      id,
      name: id,
      host: '127.0.0.1',
      status: 'online',
      portRangeStart: 4300,
      portRangeEnd: 4310,
    })
    .run();
}

function insertProject(db: DbClient, id: string, serverId: string, port: number | null): void {
  db.insert(projects)
    .values({
      id,
      name: id,
      serverId,
      repoUrl: 'https://github.com/test/repo',
      kind: 'node',
      baseDir: `/srv/frostdeploy/${id}`,
      serviceName: `fd-${id}`,
      port,
      status: 'created',
    })
    .run();
}

function insertService(
  db: DbClient,
  id: string,
  projectId: string,
  serverId: string,
  port: number | null,
): void {
  db.insert(services)
    .values({
      id,
      projectId,
      serverId,
      name: 'app',
      runtime: 'node',
      serviceName: `fd-${projectId}-${id}`,
      port,
    })
    .run();
}

describe('allocatePort', () => {
  it('skips a port occupied by a services-table row on this server', async () => {
    const db = createDb();
    insertServer(db, 'srv1');
    insertProject(db, 'proj1', 'srv1', null);
    insertService(db, 'svc1', 'proj1', 'srv1', 4300);

    const port = await allocatePort(db, 'srv1', stubExecutor());

    expect(port).toBe(4301);
  });

  it('two calls sharing a reserved set get different ports (caller adds after each call)', async () => {
    const db = createDb();
    insertServer(db, 'srv1');

    const reserved = new Set<number>();
    const first = await allocatePort(db, 'srv1', stubExecutor(), reserved);
    reserved.add(first);
    const second = await allocatePort(db, 'srv1', stubExecutor(), reserved);

    expect(first).toBe(4300);
    expect(second).toBe(4301);
    expect(first).not.toBe(second);
    // allocatePort itself must not have mutated the set beyond the caller's add
    expect(reserved).toEqual(new Set([first]));
  });

  it('skips a port reported as LISTEN by ss/netstat', async () => {
    const db = createDb();
    insertServer(db, 'srv1');
    const ssOutput = 'LISTEN 0 128 127.0.0.1:4300 0.0.0.0:*';

    const port = await allocatePort(db, 'srv1', stubExecutor(ssOutput));

    expect(port).toBe(4301);
  });
});
