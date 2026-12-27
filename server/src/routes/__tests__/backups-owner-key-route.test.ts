import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import { getSetting } from '../../services/settings-service.js';
import { OWNER_PUBLIC_KEY_SETTING_KEY } from '../../services/backup-seal.js';

/**
 * Stage 8, task 3: PUT/GET /owner-key, POST /seal-passwords.
 * sealAllPasswords is mocked — it does real S3 PUTs; the report pass-through
 * is what the route owns.
 */

vi.mock('../../services/backup-seal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/backup-seal.js')>();
  return {
    ...actual,
    sealAllPasswords: vi.fn(async () => ({
      sealed: ['srv-1', 'panel-passphrase'],
      skipped: [{ target: 'srv-2', reason: 'backup not provisioned' }],
    })),
  };
});

import { sealAllPasswords } from '../../services/backup-seal.js';
import { createBackupsRouter } from '../backups.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  // Task П4: these mount a single router without the real middleware stack, so
  // nothing would put a caller on the context and every `requirePermission`
  // gate would answer 403 — correct fail-closed behaviour, hence the explicit
  // owner here. Role-specific refusals are covered by permissions.test.ts.
  app.use('*', withUser({ role: 'owner' }));
  app.route(
    '/api/backups',
    createBackupsRouter({
      controller: { wake: vi.fn() },
      bus: { subscribe: () => () => {}, emit: () => {} },
      deps: {},
    } as never),
  );
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

let db: DbClient;
let app: ReturnType<typeof makeApp>;

beforeEach(() => {
  vi.clearAllMocks();
  db = makeDb();
  app = makeApp(db);
});

const KEY = 'ab'.repeat(32);

describe('owner key', () => {
  it('is empty until set, then round-trips, then clears', async () => {
    let res = await app.request('/api/backups/owner-key');
    expect(((await res.json()) as { data: { configured: boolean } }).data.configured).toBe(false);

    res = await app.request('/api/backups/owner-key', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ publicKey: KEY }),
    });
    expect(res.status).toBe(200);
    expect(getSetting(db, OWNER_PUBLIC_KEY_SETTING_KEY)).toBe(KEY);

    res = await app.request('/api/backups/owner-key');
    const body = (await res.json()) as { data: { publicKey: string; configured: boolean } };
    expect(body.data).toEqual({ publicKey: KEY, configured: true });

    res = await app.request('/api/backups/owner-key', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ publicKey: '' }),
    });
    expect(res.status).toBe(200);
    expect(getSetting(db, OWNER_PUBLIC_KEY_SETTING_KEY)).toBeNull();
  });

  it('rejects a malformed key', async () => {
    const res = await app.request('/api/backups/owner-key', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ publicKey: 'not-hex' }),
    });
    expect(res.status).toBe(400);
  });
});

describe('POST /api/backups/seal-passwords', () => {
  it('returns the seal report verbatim', async () => {
    const res = await app.request('/api/backups/seal-passwords', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { sealed: string[] } };
    expect(body.data.sealed).toEqual(['srv-1', 'panel-passphrase']);
    expect(vi.mocked(sealAllPasswords)).toHaveBeenCalledOnce();
  });
});

describe('GET /api/backups/servers/:id/bucket-policy', () => {
  it('400s for an unprovisioned server, serves the policy for a provisioned one', async () => {
    const { servers } = await import('@fd/db');
    const { setEncryptedSetting } = await import('../../services/settings-service.js');
    const { s3CredsSettingKey } = await import('../../services/backup-provision.js');

    db.insert(servers).values({ id: 'srv-1', name: 'srv-1', host: '203.0.113.1' }).run();
    let res = await app.request('/api/backups/servers/srv-1/bucket-policy');
    expect(res.status).toBe(400);

    setEncryptedSetting(
      db,
      s3CredsSettingKey('srv-1'),
      JSON.stringify({
        endpoint: 'https://s3.cloud.ru',
        region: 'ru-central-1',
        bucket: 'fd-backups-srv-1',
        accessKey: 'a',
        secretKey: 's',
      }),
    );
    res = await app.request('/api/backups/servers/srv-1/bucket-policy');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { bucket: string; policy: { Statement: Array<{ Action: string[] }> } };
    };
    expect(body.data.bucket).toBe('fd-backups-srv-1');
    expect(
      body.data.policy.Statement.some((s) => s.Action.includes('s3:PutLifecycleConfiguration')),
    ).toBe(true);
  });
});
