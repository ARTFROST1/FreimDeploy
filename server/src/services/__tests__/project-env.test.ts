import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { eq } from 'drizzle-orm';
import { servers, projects, services } from '@fd/db';
import type { DbClient } from '@fd/db';
import {
  setProjectEnvVars,
  getProjectEnvVars,
  getDecryptedEnvVars,
  getDecryptedEnvVar,
} from '../project-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';
const MASK = '••••••••';

function seed(): { db: DbClient; pid: string } {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(servers).values({ id: 's1', name: 's1', host: '127.0.0.1', isLocal: true }).run();
  db.insert(projects)
    .values({
      id: 'p1',
      name: 'p1',
      serverId: 's1',
      repoUrl: 'https://github.com/x/y',
      kind: 'node',
      baseDir: '/srv/p1',
      serviceName: 'fd-p1',
    })
    .run();
  return { db, pid: 'p1' };
}

/** Seeds two services (svcA, svcB) under project p1 for scoping tests. */
function seedServices(db: DbClient, pid: string): { svcA: string; svcB: string } {
  db.insert(services)
    .values([
      {
        id: 'svcA',
        projectId: pid,
        serverId: 's1',
        name: 'app',
        runtime: 'node',
        serviceName: 'fd-p1-app',
      },
      {
        id: 'svcB',
        projectId: pid,
        serverId: 's1',
        name: 'worker',
        runtime: 'node',
        role: 'worker',
        serviceName: 'fd-p1-worker',
      },
    ])
    .run();
  return { svcA: 'svcA', svcB: 'svcB' };
}

const decryptedMap = (db: DbClient, pid: string) =>
  new Map(getDecryptedEnvVars(db, pid).map((v) => [v.key, v.value]));

const envUpdatedAt = (db: DbClient, pid: string) =>
  db.select().from(projects).where(eq(projects.id, pid)).get()!.envUpdatedAt;

describe('setProjectEnvVars — no data loss (AUDIT T1.1 / T1.2)', () => {
  let db: DbClient;
  let pid: string;
  beforeEach(() => {
    ({ db, pid } = seed());
    setProjectEnvVars(db, pid, [
      { key: 'SECRET_TOKEN', value: 'real-secret', isSecret: true },
      { key: 'PUBLIC_URL', value: 'https://site.ru', isSecret: false },
    ]);
  });

  it('masks secrets on read, shows public values', () => {
    const shown = new Map(getProjectEnvVars(db, pid).map((v) => [v.key, v.value]));
    expect(shown.get('SECRET_TOKEN')).toBe(MASK);
    expect(shown.get('PUBLIC_URL')).toBe('https://site.ru');
  });

  it('T1.1: saving with a masked secret KEEPS the real value (does not encrypt the mask)', () => {
    // Simulates the UI round-trip: secret comes back as the mask, public edited
    setProjectEnvVars(db, pid, [
      { key: 'SECRET_TOKEN', value: MASK, isSecret: true },
      { key: 'PUBLIC_URL', value: 'https://new.ru', isSecret: false },
    ]);
    const dec = decryptedMap(db, pid);
    expect(dec.get('SECRET_TOKEN')).toBe('real-secret'); // NOT wiped to the mask
    expect(dec.get('PUBLIC_URL')).toBe('https://new.ru');
  });

  it('T1.2: removing a var from the payload deletes it on the server', () => {
    setProjectEnvVars(db, pid, [{ key: 'PUBLIC_URL', value: 'https://site.ru', isSecret: false }]);
    const dec = decryptedMap(db, pid);
    expect(dec.has('SECRET_TOKEN')).toBe(false);
    expect(dec.has('PUBLIC_URL')).toBe(true);
  });

  it('changing a secret to a real (non-mask) value updates it', () => {
    setProjectEnvVars(db, pid, [{ key: 'SECRET_TOKEN', value: 'rotated', isSecret: true }]);
    expect(decryptedMap(db, pid).get('SECRET_TOKEN')).toBe('rotated');
  });
});

describe('service-scoped env vars (spec D7: shared ∪ own, own wins)', () => {
  let db: DbClient;
  let pid: string;
  let svcA: string;
  let svcB: string;

  beforeEach(() => {
    ({ db, pid } = seed());
    ({ svcA, svcB } = seedServices(db, pid));
  });

  it("serviceId null/undefined reads ONLY shared (service_id IS NULL) — today's behavior", () => {
    setProjectEnvVars(db, pid, [{ key: 'SHARED_KEY', value: 'shared-val', isSecret: false }]);
    setProjectEnvVars(db, pid, [{ key: 'OWN_KEY', value: 'own-val', isSecret: false }], svcA);

    const noArg = new Map(getDecryptedEnvVars(db, pid).map((v) => [v.key, v.value]));
    expect(noArg.get('SHARED_KEY')).toBe('shared-val');
    expect(noArg.has('OWN_KEY')).toBe(false);

    const explicitNull = new Map(getDecryptedEnvVars(db, pid, null).map((v) => [v.key, v.value]));
    expect(explicitNull.get('SHARED_KEY')).toBe('shared-val');
    expect(explicitNull.has('OWN_KEY')).toBe(false);

    // getProjectEnvVars (UI reads) has the same scope
    const uiShown = new Map(getProjectEnvVars(db, pid).map((v) => [v.key, v.value]));
    expect(uiShown.get('SHARED_KEY')).toBe('shared-val');
    expect(uiShown.has('OWN_KEY')).toBe(false);
  });

  it('serviceId given merges shared ∪ own; own wins on key conflict', () => {
    setProjectEnvVars(db, pid, [
      { key: 'SHARED_ONLY', value: 'from-shared', isSecret: false },
      { key: 'CONFLICT', value: 'shared-value', isSecret: false },
    ]);
    setProjectEnvVars(
      db,
      pid,
      [
        { key: 'OWN_ONLY', value: 'from-own', isSecret: false },
        { key: 'CONFLICT', value: 'own-value', isSecret: false },
      ],
      svcA,
    );

    const merged = new Map(getDecryptedEnvVars(db, pid, svcA).map((v) => [v.key, v.value]));
    expect(merged.get('SHARED_ONLY')).toBe('from-shared');
    expect(merged.get('OWN_ONLY')).toBe('from-own');
    expect(merged.get('CONFLICT')).toBe('own-value'); // own wins

    // svcB has no own vars — sees only the shared set
    const svcBView = new Map(getDecryptedEnvVars(db, pid, svcB).map((v) => [v.key, v.value]));
    expect(svcBView.get('SHARED_ONLY')).toBe('from-shared');
    expect(svcBView.get('CONFLICT')).toBe('shared-value');
    expect(svcBView.has('OWN_ONLY')).toBe(false);

    // getProjectEnvVars mirrors the same merge for UI reads
    const uiMerged = new Map(getProjectEnvVars(db, pid, svcA).map((v) => [v.key, v.value]));
    expect(uiMerged.get('CONFLICT')).toBe('own-value');
  });

  it('getProjectEnvVars reports serviceId per row: null for shared, the scope id for own', () => {
    setProjectEnvVars(db, pid, [
      { key: 'SHARED_INHERITED', value: 'from-shared', isSecret: false }, // svcA does NOT override this one
      { key: 'CONFLICT', value: 'shared-value', isSecret: false },
    ]);
    setProjectEnvVars(
      db,
      pid,
      [
        { key: 'OWN_ONLY', value: 'from-own', isSecret: false },
        { key: 'CONFLICT', value: 'own-override', isSecret: false }, // shadows the shared row
      ],
      svcA,
    );

    // Unscoped read (no serviceId) — only shared rows, all serviceId === null
    const unscoped = getProjectEnvVars(db, pid);
    expect(unscoped.every((v) => v.serviceId === null)).toBe(true);

    // Scoped read — own rows carry the service id, inherited rows carry null
    const scoped = new Map(getProjectEnvVars(db, pid, svcA).map((v) => [v.key, v.serviceId]));
    expect(scoped.get('OWN_ONLY')).toBe(svcA); // own row
    expect(scoped.get('CONFLICT')).toBe(svcA); // overridden by svcA's own row, now carries svcA
    expect(scoped.get('SHARED_INHERITED')).toBeNull(); // untouched — still inherited

    // svcB has no own rows — everything it sees is inherited (null)
    const svcBScoped = getProjectEnvVars(db, pid, svcB);
    expect(svcBScoped.every((v) => v.serviceId === null)).toBe(true);
    expect(svcBScoped.find((v) => v.key === 'CONFLICT')?.value).toBe('shared-value');
  });

  it('setProjectEnvVars replaces ONLY the (projectId, serviceId) set — other sets untouched', () => {
    setProjectEnvVars(db, pid, [{ key: 'SHARED_KEY', value: 'shared-v1', isSecret: false }]);
    setProjectEnvVars(db, pid, [{ key: 'A_KEY', value: 'a-v1', isSecret: false }], svcA);
    setProjectEnvVars(db, pid, [{ key: 'B_KEY', value: 'b-v1', isSecret: false }], svcB);

    // Full replace of svcA's set
    setProjectEnvVars(
      db,
      pid,
      [
        { key: 'A_KEY', value: 'a-v2', isSecret: false },
        { key: 'A_NEW', value: 'a-new', isSecret: false },
      ],
      svcA,
    );

    const sharedNow = new Map(getDecryptedEnvVars(db, pid).map((v) => [v.key, v.value]));
    expect(sharedNow.get('SHARED_KEY')).toBe('shared-v1'); // untouched

    const svcBNow = new Map(getDecryptedEnvVars(db, pid, svcB).map((v) => [v.key, v.value]));
    expect(svcBNow.get('B_KEY')).toBe('b-v1'); // untouched (merge includes shared, which is also untouched)

    const svcANow = new Map(getDecryptedEnvVars(db, pid, svcA).map((v) => [v.key, v.value]));
    expect(svcANow.get('A_KEY')).toBe('a-v2');
    expect(svcANow.get('A_NEW')).toBe('a-new');
  });
});

describe('setProjectEnvVars — env_updated_at redeploy marker', () => {
  let db: DbClient;
  let pid: string;
  beforeEach(() => {
    ({ db, pid } = seed());
  });

  it('is null before any env write', () => {
    expect(envUpdatedAt(db, pid)).toBeNull();
  });

  it('bumps on a normal write', () => {
    setProjectEnvVars(db, pid, [{ key: 'A', value: 'v', isSecret: false }]);
    expect(envUpdatedAt(db, pid)).not.toBeNull();
  });

  it('writes the mark in the same millisecond-precision UTC form as the pipeline', () => {
    // The deploy pipeline compares this against deployments.finished_at, which
    // JS writes as new Date().toISOString(). datetime('now') — the obvious
    // choice, and what this column used to use — is second-precision and
    // space-separated: it sorts WRONG against an ISO string (' ' < 'T') and
    // truncates an env change back before the deploy that motivated it. This
    // assertion is the tripwire for a refactor back to it.
    setProjectEnvVars(db, pid, [{ key: 'A', value: 'v', isSecret: false }]);
    expect(envUpdatedAt(db, pid)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // ...and it really is "now" in UTC, not a local-time string wearing a Z.
    expect(Math.abs(Date.parse(envUpdatedAt(db, pid)!) - Date.now())).toBeLessThan(60_000);
  });

  it('bumps on a PUT with an empty var set', () => {
    setProjectEnvVars(db, pid, []);
    expect(envUpdatedAt(db, pid)).not.toBeNull();
  });

  it('bump survives deleting the last var (full replace down to zero rows)', () => {
    setProjectEnvVars(db, pid, [{ key: 'A', value: 'v', isSecret: false }]);
    const afterCreate = envUpdatedAt(db, pid);
    expect(afterCreate).not.toBeNull();

    // Removing the only var: max(updated_at) over env_variables rows would
    // see nothing (T1.2 style full replace to zero rows) — the marker on
    // `projects` must still move because this is a separate column, not
    // derived from the (now-empty) env_variables set.
    setProjectEnvVars(db, pid, []);
    const afterDelete = envUpdatedAt(db, pid);
    expect(afterDelete).not.toBeNull();
    expect(db.select().from(services).all()).toEqual([]); // sanity: no residual services in this suite
    expect(decryptedMap(db, pid).size).toBe(0);
  });

  it('is scoped per project id (writing project A does not touch project B)', () => {
    db.insert(projects)
      .values({
        id: 'p2',
        name: 'p2',
        serverId: 's1',
        repoUrl: 'https://github.com/x/y',
        kind: 'node',
        baseDir: '/srv/p2',
        serviceName: 'fd-p2',
      })
      .run();
    setProjectEnvVars(db, pid, [{ key: 'A', value: 'v', isSecret: false }]);
    expect(envUpdatedAt(db, pid)).not.toBeNull();
    expect(envUpdatedAt(db, 'p2')).toBeNull();
  });
});

describe('setProjectEnvVars — buildExposed persistence (mirrors isSecret)', () => {
  let db: DbClient;
  let pid: string;
  beforeEach(() => {
    ({ db, pid } = seed());
  });

  it('defaults to false when not specified', () => {
    setProjectEnvVars(db, pid, [{ key: 'A', value: 'v', isSecret: false }]);
    const rows = getProjectEnvVars(db, pid);
    expect(rows.find((r) => r.key === 'A')!.buildExposed).toBe(false);
  });

  it('an explicit true is persisted and visible via getProjectEnvVars / getDecryptedEnvVars', () => {
    setProjectEnvVars(db, pid, [
      { key: 'BUILD_FLAG', value: 'v', isSecret: false, buildExposed: true },
    ]);
    expect(getProjectEnvVars(db, pid).find((r) => r.key === 'BUILD_FLAG')!.buildExposed).toBe(true);
    expect(getDecryptedEnvVars(db, pid).find((r) => r.key === 'BUILD_FLAG')!.buildExposed).toBe(
      true,
    );
  });

  it('T1.1-style: saving a masked secret KEEPS the prior buildExposed flag', () => {
    setProjectEnvVars(db, pid, [
      { key: 'SECRET_TOKEN', value: 'real-secret', isSecret: true, buildExposed: true },
    ]);
    // UI round-trip: value comes back as the mask, buildExposed omitted (not
    // resent by a client that doesn't know about the field yet).
    setProjectEnvVars(db, pid, [{ key: 'SECRET_TOKEN', value: MASK, isSecret: true }]);
    expect(getProjectEnvVars(db, pid).find((r) => r.key === 'SECRET_TOKEN')!.buildExposed).toBe(
      true,
    );
  });

  it('an explicit false on a masked-value update turns it back off', () => {
    setProjectEnvVars(db, pid, [
      { key: 'SECRET_TOKEN', value: 'real-secret', isSecret: true, buildExposed: true },
    ]);
    setProjectEnvVars(db, pid, [
      { key: 'SECRET_TOKEN', value: MASK, isSecret: true, buildExposed: false },
    ]);
    expect(getProjectEnvVars(db, pid).find((r) => r.key === 'SECRET_TOKEN')!.buildExposed).toBe(
      false,
    );
  });
});

describe('getDecryptedEnvVar — one-key reveal', () => {
  let db: DbClient;
  let pid: string;
  beforeEach(() => {
    ({ db, pid } = seed());
  });

  it('decrypts a shared secret by exact key', () => {
    setProjectEnvVars(db, pid, [{ key: 'SECRET_TOKEN', value: 'real-secret', isSecret: true }]);
    expect(getDecryptedEnvVar(db, pid, undefined, 'SECRET_TOKEN')).toBe('real-secret');
  });

  it('returns null for an unknown key', () => {
    expect(getDecryptedEnvVar(db, pid, undefined, 'NOPE')).toBeNull();
  });

  it('scopes to the exact serviceId — does not fall back to shared, does not merge', () => {
    const { svcA } = seedServices(db, pid);
    setProjectEnvVars(db, pid, [{ key: 'K', value: 'shared-value', isSecret: true }]);
    setProjectEnvVars(db, pid, [{ key: 'K', value: 'own-value', isSecret: true }], svcA);

    expect(getDecryptedEnvVar(db, pid, undefined, 'K')).toBe('shared-value');
    expect(getDecryptedEnvVar(db, pid, svcA, 'K')).toBe('own-value');
  });

  it('a key that only exists at the shared scope 404s (returns null) when queried under a service', () => {
    const { svcA } = seedServices(db, pid);
    setProjectEnvVars(db, pid, [{ key: 'SHARED_ONLY', value: 'v', isSecret: true }]);
    expect(getDecryptedEnvVar(db, pid, svcA, 'SHARED_ONLY')).toBeNull();
  });
});
