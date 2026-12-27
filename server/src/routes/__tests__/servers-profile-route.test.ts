import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, sshKeys } from '@fd/db';
import type { DbClient } from '@fd/db';
import serversRoutes from '../servers.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

// POST / shells out to ssh-keygen for a real keypair — stub it, but keep the
// DB insert so the sshKeyId foreign key on servers stays satisfied.
vi.mock('../../services/ssh-key-service.js', async () => {
  const actual = await vi.importActual<object>('../../services/ssh-key-service.js');
  return {
    ...actual,
    generateSshKey: async (db: DbClient, name: string) => {
      const row = db
        .insert(sshKeys)
        .values({ name, encryptedPrivateKey: 'enc:test', publicKey: 'ssh-ed25519 AAAA test' })
        .returning()
        .get();
      return { id: row.id, publicKey: row.publicKey };
    },
  };
});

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
  app.route('/api/servers', serversRoutes);
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedServer(db: DbClient, profile: 'owner' | 'guest', id = `srv-${profile}`): string {
  db.insert(servers).values({ id, name: id, host: '203.0.113.10', isLocal: false, profile }).run();
  return id;
}

let db: DbClient;
let app: ReturnType<typeof makeApp>;

beforeEach(() => {
  db = makeDb();
  app = makeApp(db);
});

// Guest mode is retired (owner decision 2026-08-13). These tests pin the
// closed front door: no path may turn a server INTO guest anymore, while
// servers that are already guest must keep working untouched.
describe('guest profile retirement', () => {
  it('PUT /:id rejects switching an owner server INTO guest with a Russian message', async () => {
    const id = seedServer(db, 'owner');
    const res = await app.request(`/api/servers/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile: 'guest' }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { success: boolean; error: { message: string } };
    expect(body.success).toBe(false);
    expect(body.error.message).toContain('Guest-режим выведен из эксплуатации');

    const row = db.select().from(servers).where(eq(servers.id, id)).get();
    expect(row?.profile).toBe('owner');
  });

  it('PUT /:id keeps an idempotent guest→guest update working (existing rows must not break)', async () => {
    const id = seedServer(db, 'guest');
    const res = await app.request(`/api/servers/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile: 'guest' }),
    });
    expect(res.status).toBe(200);
    const row = db.select().from(servers).where(eq(servers.id, id)).get();
    expect(row?.profile).toBe('guest');
  });

  it('PUT /:id still allows a guest server to become owner (the only way OUT stays open)', async () => {
    const id = seedServer(db, 'guest');
    const res = await app.request(`/api/servers/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile: 'owner' }),
    });
    expect(res.status).toBe(200);
    const row = db.select().from(servers).where(eq(servers.id, id)).get();
    expect(row?.profile).toBe('owner');
  });

  it('POST / cannot create a guest server — an injected profile is ignored, the row is owner', async () => {
    const res = await app.request('/api/servers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // createServerSchema has no `profile` field: a smuggled value is stripped.
      body: JSON.stringify({ name: 'fresh-box', host: '203.0.113.11', profile: 'guest' }),
    });
    expect(res.status).toBe(201);
    const row = db.select().from(servers).where(eq(servers.name, 'fresh-box')).get();
    expect(row?.profile).toBe('owner');
  });
});
