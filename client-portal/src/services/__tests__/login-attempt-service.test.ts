import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as schema from '../../db/schema.js';
import { createDb, type DbClient } from '../../db/client.js';
import {
  BACKOFF_MS,
  DECAY_MS,
  FAILURE_THRESHOLD,
  getLockoutState,
  logFailedAttempt,
  normalizeEmail,
  pruneLoginAttempts,
  recordAttempt,
  reserveLoginAttempt,
} from '../login-attempt-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../db/migrations');
const T0 = Date.parse('2026-07-30T12:00:00.000Z');
const EMAIL = 'client@example.com';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function fail(db: DbClient, at: number, email = EMAIL): void {
  recordAttempt(db, { email, ip: '203.0.113.7', ok: false, now: at });
}

describe('atomic attempt reservation (F28)', () => {
  it('admits only the threshold number of verifications even when callers share stale state', () => {
    const db = makeDb();
    const verdicts = Array.from({ length: FAILURE_THRESHOLD + 3 }, (_, i) =>
      reserveLoginAttempt(db, { email: EMAIL, ip: `203.0.113.${i}`, now: T0 + i }),
    );

    expect(verdicts.filter((v) => !v.locked)).toHaveLength(FAILURE_THRESHOLD);
    expect(verdicts.slice(FAILURE_THRESHOLD).every((v) => v.locked)).toBe(true);
    expect(getLockoutState(db, EMAIL, T0 + 100).failures).toBe(FAILURE_THRESHOLD);
  });

  it('a success cancels the pessimistic reservation', () => {
    const db = makeDb();
    expect(reserveLoginAttempt(db, { email: EMAIL, ip: '203.0.113.1', now: T0 }).locked).toBe(
      false,
    );
    recordAttempt(db, { email: EMAIL, ip: '203.0.113.1', ok: true, now: T0 + 1 });
    expect(getLockoutState(db, EMAIL, T0 + 2).failures).toBe(0);
  });
});

describe('normalizeEmail', () => {
  it('lowercases and trims, so capitalisation cannot create a second bucket', () => {
    expect(normalizeEmail('  Client@Example.COM ')).toBe('client@example.com');
  });
});

describe('getLockoutState', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
  });

  it('is open with no history', () => {
    expect(getLockoutState(db, EMAIL, T0)).toEqual({
      locked: false,
      retryAfterSec: 0,
      failures: 0,
    });
  });

  it('stays open below the threshold', () => {
    for (let i = 0; i < FAILURE_THRESHOLD - 1; i++) fail(db, T0 + i * 1000);
    const state = getLockoutState(db, EMAIL, T0 + 10_000);
    expect(state.locked).toBe(false);
    expect(state.failures).toBe(FAILURE_THRESHOLD - 1);
  });

  it('locks on the threshold failure, for the first backoff step', () => {
    for (let i = 0; i < FAILURE_THRESHOLD; i++) fail(db, T0 + i * 1000);
    const lastFailure = T0 + (FAILURE_THRESHOLD - 1) * 1000;

    const state = getLockoutState(db, EMAIL, lastFailure + 1000);
    expect(state.locked).toBe(true);
    expect(state.retryAfterSec).toBe(Math.ceil((BACKOFF_MS[0]! - 1000) / 1000));

    // Open again once the step elapses.
    expect(getLockoutState(db, EMAIL, lastFailure + BACKOFF_MS[0]!).locked).toBe(false);
  });

  it('escalates 15 min → 1 h → 24 h as failures keep coming', () => {
    for (let i = 0; i < FAILURE_THRESHOLD; i++) fail(db, T0 + i);
    const expectLockedFor = (ms: number, at: number) => {
      const state = getLockoutState(db, EMAIL, at);
      expect(state.locked).toBe(true);
      expect(state.retryAfterSec).toBeCloseTo(Math.ceil(ms / 1000), -1);
    };
    expectLockedFor(BACKOFF_MS[0]!, T0 + FAILURE_THRESHOLD);

    fail(db, T0 + 1000);
    expectLockedFor(BACKOFF_MS[1]!, T0 + 1000);

    fail(db, T0 + 2000);
    expectLockedFor(BACKOFF_MS[2]!, T0 + 2000);

    // Caps at the longest step rather than growing without bound.
    fail(db, T0 + 3000);
    fail(db, T0 + 4000);
    expectLockedFor(BACKOFF_MS[2]!, T0 + 4000);
  });

  it('a successful attempt resets the streak', () => {
    for (let i = 0; i < FAILURE_THRESHOLD; i++) fail(db, T0 + i);
    expect(getLockoutState(db, EMAIL, T0 + 100).locked).toBe(true);

    recordAttempt(db, { email: EMAIL, ip: '203.0.113.7', ok: true, now: T0 + 200 });
    expect(getLockoutState(db, EMAIL, T0 + 300)).toEqual({
      locked: false,
      retryAfterSec: 0,
      failures: 0,
    });
  });

  it('keys on the ACCOUNT, so a different email is unaffected', () => {
    for (let i = 0; i < FAILURE_THRESHOLD; i++) fail(db, T0 + i);
    expect(getLockoutState(db, EMAIL, T0 + 100).locked).toBe(true);
    expect(getLockoutState(db, 'someone-else@example.com', T0 + 100).locked).toBe(false);
  });

  it('cannot be bypassed by varying capitalisation or padding of the email', () => {
    for (let i = 0; i < FAILURE_THRESHOLD; i++) fail(db, T0 + i, ' Client@EXAMPLE.com ');
    expect(getLockoutState(db, EMAIL, T0 + 100).locked).toBe(true);
    expect(getLockoutState(db, 'CLIENT@example.com', T0 + 100).locked).toBe(true);
  });

  it('lets failures decay, so an old typo does not haunt the account', () => {
    for (let i = 0; i < FAILURE_THRESHOLD; i++) fail(db, T0 + i);
    // Past the horizon by a clear margin — the counting window is
    // `[now - DECAY_MS, now]`, so a "+1 ms" probe would still catch the tail of
    // the burst and prove nothing.
    expect(getLockoutState(db, EMAIL, T0 + DECAY_MS + 60_000)).toEqual({
      locked: false,
      retryAfterSec: 0,
      failures: 0,
    });
  });

  it('records attempts for an UNKNOWN email too — refusing to would be an enumeration oracle', () => {
    for (let i = 0; i < FAILURE_THRESHOLD; i++) fail(db, T0 + i, 'nobody@example.com');
    expect(getLockoutState(db, 'nobody@example.com', T0 + 100).locked).toBe(true);
  });
});

describe('persistence across a restart', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fd-portal-lockout-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // THE finding this table exists for: the previous limiter was an in-memory Map,
  // so `systemctl restart` zeroed every counter. Two separate `createDb` calls
  // against the same file stand in for that restart.
  it('a lockout survives the process being restarted', () => {
    const path = join(dir, 'portal.db');

    const first = createDb(path);
    migrate(first.db as never, { migrationsFolder: MIGRATIONS });
    for (let i = 0; i < FAILURE_THRESHOLD; i++) {
      recordAttempt(first.db as unknown as DbClient, {
        email: EMAIL,
        ip: '203.0.113.7',
        ok: false,
        now: T0 + i,
      });
    }
    expect(getLockoutState(first.db as unknown as DbClient, EMAIL, T0 + 100).locked).toBe(true);
    first.sqlite.close();

    const second = createDb(path);
    expect(getLockoutState(second.db as unknown as DbClient, EMAIL, T0 + 100).locked).toBe(true);
    second.sqlite.close();
  });
});

describe('logFailedAttempt', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('emits one machine-readable warning line, with the IP', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logFailedAttempt({
      email: ' Client@Example.com ',
      ip: '203.0.113.7',
      reason: 'bad-password',
      failures: 3,
      lockedForSec: 0,
    });

    expect(warn).toHaveBeenCalledTimes(1);
    const line = JSON.parse(warn.mock.calls[0]![0] as string) as Record<string, unknown>;
    expect(line['event']).toBe('portal.login.failed');
    expect(line['email']).toBe('client@example.com');
    expect(line['ip']).toBe('203.0.113.7');
    expect(line['reason']).toBe('bad-password');
    expect(line['failures']).toBe(3);
  });
});

describe('pruneLoginAttempts', () => {
  it('drops rows past the decay horizon and keeps the rest', () => {
    const db = makeDb();
    fail(db, T0 - DECAY_MS - 60_000); // stale
    fail(db, T0 - 60_000); // recent

    expect(pruneLoginAttempts(db, T0)).toBe(1);
    expect(db.select().from(schema.portalLoginAttempts).all()).toHaveLength(1);
  });
});
