import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import * as proxyService from '../proxy-service';
import {
  getRoutes,
  verifyDns,
  verifyDnsWithRetry,
  getServerIp,
  checkSslStatus,
} from '../proxy-service';
const REAL_PLATFORM = process.platform;
function stubPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}
function restorePlatform(): void {
  Object.defineProperty(process, 'platform', { value: REAL_PLATFORM, configurable: true });
}

function createTestDb() {
  const sqlite = new Database(':memory:');
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema });
  migrate(db, {
    migrationsFolder: resolve(
      import.meta.dirname,
      '..',
      '..',
      '..',
      '..',
      'packages',
      'db',
      'src',
      'migrations',
    ),
  });
  return { db, sqlite };
}

// v1 mutated individual Caddy routes through the admin API. The config is now
// rendered whole from the DB and POSTed to /load, so a per-route mutation is a
// competing source of truth. removeRoute was worse than redundant: it deleted
// `/id/route-<domain>`, an id the rendered config never sets, so detaching a
// domain left it serving. Keeping the exports around invites their reuse.
describe('per-route mutation helpers', () => {
  it('no longer exist', () => {
    expect(proxyService).not.toHaveProperty('addRoute');
    expect(proxyService).not.toHaveProperty('removeRoute');
  });
});

describe('getRoutes (macOS stub)', () => {
  beforeEach(() => stubPlatform('darwin'));
  afterEach(restorePlatform);

  it('returns empty array on macOS', async () => {
    const routes = await getRoutes();
    expect(routes).toEqual([]);
  });
});

// verifyDns no longer stubs itself out on macOS — it uses Node's resolver, so it
// behaves identically in development and production. Resolution itself is
// covered against a mocked resolver in verify-dns.test.ts; this only pins that
// input validation happens before any lookup is attempted.
describe('verifyDns', () => {
  it('validates domain input', async () => {
    await expect(verifyDns('not valid!', '1.2.3.4')).rejects.toThrow('Invalid domain');
  });
});

describe('getServerIp (macOS stub)', () => {
  beforeEach(() => stubPlatform('darwin'));
  afterEach(restorePlatform);

  it('returns 127.0.0.1 on macOS', async () => {
    const ip = await getServerIp();
    expect(ip).toBe('127.0.0.1');
  });
});

describe('checkSslStatus (macOS stub)', () => {
  let db: ReturnType<typeof createTestDb>['db'];

  beforeEach(() => {
    stubPlatform('darwin');
    const ctx = createTestDb();
    db = ctx.db;
  });
  afterEach(restorePlatform);

  it('returns pending on macOS', async () => {
    const result = await checkSslStatus(db, 'example.com');
    expect(result.sslStatus).toBe('pending');
  });
});

describe('verifyDnsWithRetry (macOS stub)', () => {
  let db: ReturnType<typeof createTestDb>['db'];

  beforeEach(() => {
    const ctx = createTestDb();
    db = ctx.db;
  });

  it('returns false on macOS with maxAttempts=1', async () => {
    const result = await verifyDnsWithRetry(db, 'example.com', '1.2.3.4', 1, 0);
    expect(result).toBe(false);
  });
});
