import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, type DbClient } from '@fd/db';
import type { CurrentUserContext } from '../../middleware/auth.js';
import { sshHostKeyFingerprint } from '../../services/ssh-host-key-service.js';

const scanSshHostKeys = vi.hoisted(() => vi.fn());
vi.mock('../../services/ssh-host-key-service.js', async (original) => ({
  ...(await original()),
  scanSshHostKeys,
}));

import serversRoutes from '../servers.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

function publicKey(): string {
  const algorithm = Buffer.from('ssh-ed25519');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(algorithm.length);
  return `ssh-ed25519 ${Buffer.concat([length, algorithm, Buffer.alloc(32, 9)]).toString('base64')}`;
}

function makeApp(role: CurrentUserContext['role']) {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(servers).values({ id: 'remote', name: 'remote', host: '203.0.113.9' }).run();
  const app = new Hono<{ Variables: { db: DbClient; user: CurrentUserContext } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    c.set('user', { id: 'u1', username: role, displayName: role, role, sessionId: 's1' });
    await next();
  });
  app.route('/api/servers', serversRoutes);
  return { app, db };
}

describe('server SSH host key routes', () => {
  const key = publicKey();
  const fingerprint = sshHostKeyFingerprint(key);

  beforeEach(() => {
    scanSshHostKeys.mockReset();
    scanSshHostKeys.mockResolvedValue([{ publicKey: key, fingerprint, algorithm: 'ssh-ed25519' }]);
  });

  it('scan is observational and does not persist trust', async () => {
    const { app, db } = makeApp('admin');
    const response = await app.request('/api/servers/remote/host-key/scan', { method: 'POST' });
    expect(response.status).toBe(200);
    expect(
      db.select().from(servers).where(eq(servers.id, 'remote')).get()?.sshHostFingerprint,
    ).toBeNull();
  });

  it('allows only an owner to confirm or rotate trust', async () => {
    const { app } = makeApp('admin');
    const response = await app.request('/api/servers/remote/host-key/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ publicKey: key, fingerprint }),
    });
    expect(response.status).toBe(403);
  });

  it('rechecks the live key and persists the owner-confirmed identity', async () => {
    const { app, db } = makeApp('owner');
    const response = await app.request('/api/servers/remote/host-key/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ publicKey: key, fingerprint }),
    });
    expect(response.status).toBe(200);
    const stored = db.select().from(servers).where(eq(servers.id, 'remote')).get();
    expect(stored?.sshHostPublicKey).toBe(key);
    expect(stored?.sshHostFingerprint).toBe(fingerprint);
    expect(stored?.sshHostKeyVerifiedAt).toBeTruthy();
  });

  it('refuses confirmation when the network key changed after inspection', async () => {
    scanSshHostKeys.mockResolvedValue([]);
    const { app } = makeApp('owner');
    const response = await app.request('/api/servers/remote/host-key/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ publicKey: key, fingerprint }),
    });
    expect(response.status).toBe(409);
  });

  it('invalidates a pin when the SSH endpoint changes', async () => {
    const { app, db } = makeApp('owner');
    db.update(servers)
      .set({
        sshHostPublicKey: key,
        sshHostFingerprint: fingerprint,
        sshHostKeyVerifiedAt: new Date().toISOString(),
      })
      .where(eq(servers.id, 'remote'))
      .run();

    const response = await app.request('/api/servers/remote', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ host: '203.0.113.10' }),
    });
    expect(response.status).toBe(200);
    const stored = db.select().from(servers).where(eq(servers.id, 'remote')).get();
    expect(stored?.sshHostFingerprint).toBeNull();
    expect(stored?.sshHostPublicKey).toBeNull();
    expect(stored?.sshHostKeyVerifiedAt).toBeNull();
  });
});
