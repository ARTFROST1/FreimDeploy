import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { hostname } from 'node:os';
import * as schema from '@fd/db';
import { auditLog } from '@fd/db';
import type { DbClient } from '@fd/db';
import { USERNAME_RE } from '@fd/shared';
import {
  recordAudit,
  recordCliAudit,
  cliActorName,
  redactDetails,
  listAudit,
  listAuditEvents,
  pruneAuditLog,
  AUDIT_RETENTION_MS,
  AUDIT_EVENTS,
} from '../audit-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

describe('redactDetails — the backstop against an audit trail that stores secrets', () => {
  it('replaces anything whose KEY looks like a credential', () => {
    const out = redactDetails({
      project: 'les-mubles',
      password: 'hunter2',
      webhookSecret: 'abc',
      apiKey: 'k',
      github_pat: 'ghp_x',
      privateKey: '-----BEGIN',
      totpSecret: 'JBSWY',
      recoveryCode: 'aaaa-bbbb',
      sessionToken: 't',
      passwordHash: 'scrypt$…',
      authorization: 'Bearer x',
    });
    expect(out.project).toBe('les-mubles');
    for (const key of [
      'password',
      'webhookSecret',
      'apiKey',
      'github_pat',
      'privateKey',
      'totpSecret',
      'recoveryCode',
      'sessionToken',
      'passwordHash',
      'authorization',
    ]) {
      expect(out[key]).toBe('[redacted]');
    }
  });

  it('reaches into nested objects — that is where a secret hides from a key check', () => {
    const out = redactDetails({ payload: { name: 'ok', clientSecret: 'shh' } });
    expect(out.payload).toMatchObject({ name: 'ok', clientSecret: '[redacted]' });
  });

  it('stops descending past the depth limit instead of copying blind', () => {
    // Review M5: the comment promised "one level of recursion" while the code
    // recursed without limit. Unbounded meant a deep or cyclic object either
    // blew the stack or reached JSON.stringify, where recordAudit's try/catch
    // would swallow the whole entry — losing exactly the row worth keeping.
    const deep = { a: { b: { c: { d: { secret: 'shh', plain: 'x' } } } } };
    const out = redactDetails(deep);
    // Three levels are walked (a → b → c), the fourth is summarised.
    const level3 = ((out.a as Record<string, unknown>).b as Record<string, unknown>).c as Record<
      string,
      unknown
    >;
    expect(level3.d).toBe('[nested]');
  });

  it('survives a cyclic object without losing the entry', () => {
    const cyclic: Record<string, unknown> = { name: 'ok' };
    cyclic.self = cyclic;
    expect(() => redactDetails(cyclic)).not.toThrow();
    expect(redactDetails(cyclic).name).toBe('ok');
  });

  it('caps long strings — an audit row is a fact, not a log line', () => {
    const out = redactDetails({ note: 'x'.repeat(5000) });
    expect(String(out.note).length).toBeLessThan(300);
  });

  it('keeps an env var KEY (that is the point of env.revealed) but not a value', () => {
    const out = redactDetails({ envKey: 'DATABASE_URL', projectId: 'p1' });
    expect(out.envKey).toBe('DATABASE_URL');
  });

  it('drops undefined instead of writing nulls nobody can interpret', () => {
    expect(redactDetails({ a: undefined, b: null })).toEqual({ b: null });
  });
});

describe('recordAudit', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
  });

  it('writes an entry with the denormalised username', () => {
    recordAudit(db, {
      event: AUDIT_EVENTS.loginOk,
      userId: null,
      username: 'ivan',
      ip: '203.0.113.9',
      details: { role: 'admin' },
    });
    const [entry] = listAudit(db);
    expect(entry).toMatchObject({
      event: 'auth.login',
      username: 'ivan',
      ip: '203.0.113.9',
      details: { role: 'admin' },
    });
  });

  it('defaults the actor to `system` for actions with no session behind them', () => {
    recordAudit(db, { event: 'settings.changed' });
    expect(listAudit(db)[0]!.username).toBe('system');
  });

  it('NEVER throws, even when the table is not there', () => {
    // An un-migrated database: `insert into audit_log` raises SQLITE_ERROR.
    const noTable = drizzle(new Database(':memory:'), { schema }) as unknown as DbClient;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Losing an audit row is bad; failing the login it was describing is worse.
    expect(() => recordAudit(noTable, { event: 'auth.login', username: 'owner' })).not.toThrow();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('writes no `details` column at all when there is nothing to add', () => {
    recordAudit(db, { event: 'auth.logout', username: 'owner' });
    expect(listAudit(db)[0]!.details).toBeNull();
  });

  it('reports whether the row landed, for the CLI tools that must say so', () => {
    expect(recordAudit(db, { event: 'auth.logout', username: 'owner' })).toBe(true);
    const noTable = drizzle(new Database(':memory:'), { schema }) as unknown as DbClient;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(recordAudit(noTable, { event: 'auth.logout', username: 'owner' })).toBe(false);
    warn.mockRestore();
  });
});

/**
 * QA F-26: tools in `server/scripts/` run from the server shell with no session
 * and no logged-in account behind them, and the trail has to say so honestly.
 */
describe('recordCliAudit', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
  });

  it('names the actor `cli@<host>` — never a panel account, never `system`', () => {
    recordCliAudit(db, AUDIT_EVENTS.userPasswordReset, { target: 'owner', revoked: 3 });
    const [entry] = listAudit(db);
    expect(entry!.username).toBe(`cli@${hostname()}`);
    expect(entry!.username).not.toBe('owner');
    expect(entry!.username).not.toBe('system');
    // No session, so nothing to attribute it to.
    expect(entry!.userId).toBeNull();
    expect(entry!.ip).toBeNull();
    expect(entry!.details).toMatchObject({ target: 'owner', revoked: 3 });
  });

  it('cannot be forged by an account with that name — `@` is illegal in a username', () => {
    // If `cli` alone were the actor, someone could create the account `cli` and
    // every shell action would become indistinguishable from that user's.
    expect(USERNAME_RE.test('cli')).toBe(true);
    expect(USERNAME_RE.test(cliActorName())).toBe(false);
  });

  it('records the unix user, because root and frostdeploy are not the same finding', () => {
    recordCliAudit(db, AUDIT_EVENTS.secretsReencrypted, { converted: 2 });
    expect(listAudit(db)[0]!.details).toHaveProperty('osUser');
  });

  it('never throws and reports failure, so a broken journal cannot break a recovery tool', () => {
    const noTable = drizzle(new Database(':memory:'), { schema }) as unknown as DbClient;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => recordCliAudit(noTable, AUDIT_EVENTS.userPasswordReset)).not.toThrow();
    expect(recordCliAudit(noTable, AUDIT_EVENTS.userPasswordReset)).toBe(false);
    warn.mockRestore();
  });
});

describe('listAudit / listAuditEvents', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    for (const event of ['auth.login', 'auth.login', 'user.created', 'env.revealed']) {
      recordAudit(db, { event, username: 'owner' });
    }
  });

  it('filters by exact event', () => {
    expect(listAudit(db, { event: 'auth.login' })).toHaveLength(2);
  });

  it('caps the limit so a caller cannot ask for the whole table', () => {
    expect(listAudit(db, { limit: 100_000 }).length).toBeLessThanOrEqual(1000);
  });

  it('reports the distinct vocabulary present, sorted', () => {
    expect(listAuditEvents(db)).toEqual(['auth.login', 'env.revealed', 'user.created']);
  });
});

describe('pruneAuditLog — 90-day retention', () => {
  it('drops entries older than the window and keeps the rest', () => {
    const db = makeDb();
    const now = Date.now();
    const stamp = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

    db.insert(auditLog)
      .values([
        { event: 'old', username: 'owner', ts: stamp(now - AUDIT_RETENTION_MS - 86_400_000) },
        { event: 'fresh', username: 'owner', ts: stamp(now - 86_400_000) },
      ])
      .run();

    expect(pruneAuditLog(db, now)).toBe(1);
    expect(listAudit(db).map((e) => e.event)).toEqual(['fresh']);
  });
});
