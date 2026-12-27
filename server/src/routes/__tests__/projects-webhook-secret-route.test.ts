import { describe, it, expect, beforeEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { auditLog, servers, projects, users } from '@fd/db';
import type { DbClient } from '@fd/db';
import { createProjectsRouter } from '../projects.js';
import { decrypt } from '../../lib/crypto.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

type Env = { Variables: { db: DbClient } };

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

/** Enough of WorkerRuntime for this route: nothing is enqueued here. */
function fakeRuntime() {
  return {
    bus: { subscribe: () => () => {}, emit: () => {} },
    controller: { wake: () => {} },
  } as never;
}

function makeApp(db: DbClient) {
  const app = new Hono<Env>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  // Task П4: these mount a single router without the real middleware stack, so
  // nothing would put a caller on the context and every `requirePermission`
  // gate would answer 403 — correct fail-closed behaviour, hence the explicit
  // owner here. Role-specific refusals are covered by permissions.test.ts.
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/projects', createProjectsRouter(fakeRuntime()));
  return app;
}

function seedProject(db: DbClient) {
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
  // `audit_log.user_id` is a real FK: without this row the entry is dropped
  // silently (recordAudit never throws) and the assertions below would be
  // testing the fixture rather than the route.
  db.insert(users)
    .values({ id: 'test-user-id', username: 'owner', passwordHash: 'x', role: 'owner' })
    .run();
  db.insert(projects)
    .values({
      id: 'p1',
      name: 'shop',
      serverId: 'local',
      repoUrl: 'https://github.com/acme/shop',
      branch: 'main',
      kind: 'static',
      baseDir: '/srv/frostdeploy/shop',
      serviceName: 'fd-shop',
      status: 'active',
    })
    .run();
}

describe('POST /api/projects/:id/webhook-secret', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    seedProject(db);
  });

  it('issues a 64-char hex secret and stores it encrypted', async () => {
    const app = makeApp(db);
    const res = await app.request('/api/projects/p1/webhook-secret', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: true; data: { secret: string } };
    expect(body.success).toBe(true);
    expect(body.data.secret).toMatch(/^[0-9a-f]{64}$/);

    const row = db.select().from(projects).where(eq(projects.id, 'p1')).get();
    expect(row?.webhookSecret).toBeTruthy();
    expect(row!.webhookSecret).not.toBe(body.data.secret); // stored encrypted, not plaintext
    expect(decrypt(row!.webhookSecret!, process.env.ENCRYPTION_KEY!)).toBe(body.data.secret);
  });

  it('rotating replaces the previous secret (old one no longer verifies)', async () => {
    const app = makeApp(db);
    const first = await app.request('/api/projects/p1/webhook-secret', { method: 'POST' });
    const firstSecret = ((await first.json()) as { data: { secret: string } }).data.secret;

    const second = await app.request('/api/projects/p1/webhook-secret', { method: 'POST' });
    const secondSecret = ((await second.json()) as { data: { secret: string } }).data.secret;

    expect(secondSecret).not.toBe(firstSecret);

    const row = db.select().from(projects).where(eq(projects.id, 'p1')).get();
    expect(decrypt(row!.webhookSecret!, process.env.ENCRYPTION_KEY!)).toBe(secondSecret);
  });

  it('404s NOT_FOUND for a nonexistent project', async () => {
    const app = makeApp(db);
    const res = await app.request('/api/projects/nope/webhook-secret', { method: 'POST' });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
  });

  /**
   * Финальное ревью, F3. This secret deploys code to a client server without a
   * panel session — the same weight of act as revealing an env secret, which
   * has been audited since task П4. Without an entry the trail shows only the
   * consequence (`deploy.triggered` by `system`) and never who opened the door.
   */
  it('records webhook_secret.issued — the fact and the actor, never the secret', async () => {
    const app = makeApp(db);
    const res = await app.request('/api/projects/p1/webhook-secret', { method: 'POST' });
    const secret = ((await res.json()) as { data: { secret: string } }).data.secret;

    const entries = db.select().from(auditLog).all();
    expect(entries.map((e) => e.event)).toEqual(['webhook_secret.issued']);
    expect(entries[0]!.username).toBe('owner');
    expect(JSON.parse(entries[0]!.details ?? '{}')).toEqual({ projectId: 'p1', rotated: false });
    // The whole row, serialised — the secret must appear nowhere in it.
    expect(JSON.stringify(entries[0])).not.toContain(secret);
  });

  it('marks a ROTATION as such — replacing a working secret is the shape a compromise takes', async () => {
    const app = makeApp(db);
    await app.request('/api/projects/p1/webhook-secret', { method: 'POST' });
    await app.request('/api/projects/p1/webhook-secret', { method: 'POST' });

    const details = db
      .select()
      .from(auditLog)
      .all()
      .map((e) => JSON.parse(e.details ?? '{}') as { rotated: boolean });
    expect(details.map((d) => d.rotated)).toEqual([false, true]);
  });

  it('does not journal a refused issue', async () => {
    const app = makeApp(db);
    await app.request('/api/projects/nope/webhook-secret', { method: 'POST' });
    // "Somebody tried and nothing happened" is noise, and the trail already
    // drops it everywhere else (see audit-service's rule for failed webhooks).
    expect(db.select().from(auditLog).all()).toEqual([]);
  });
});

describe('DELETE /api/projects/:id/webhook-secret', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    seedProject(db);
  });

  it('records webhook_secret.revoked next to the issue entry', async () => {
    const app = makeApp(db);
    await app.request('/api/projects/p1/webhook-secret', { method: 'POST' });
    await app.request('/api/projects/p1/webhook-secret', { method: 'DELETE' });

    expect(
      db
        .select()
        .from(auditLog)
        .all()
        .map((e) => e.event)
        .sort(),
    ).toEqual(['webhook_secret.issued', 'webhook_secret.revoked']);
  });

  it('revokes a previously issued secret', async () => {
    const app = makeApp(db);
    await app.request('/api/projects/p1/webhook-secret', { method: 'POST' });

    const res = await app.request('/api/projects/p1/webhook-secret', { method: 'DELETE' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ success: true, data: { revoked: true } });

    const row = db.select().from(projects).where(eq(projects.id, 'p1')).get();
    expect(row?.webhookSecret).toBeNull();
  });

  it('404s NOT_FOUND for a nonexistent project', async () => {
    const app = makeApp(db);
    const res = await app.request('/api/projects/nope/webhook-secret', { method: 'DELETE' });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
  });
});

describe('GET /api/projects/:id — secrets never leak', () => {
  it('exposes hasWebhookSecret but never the ciphertext, alongside hasPortalAccess', async () => {
    const db = makeDb();
    seedProject(db);
    const app = makeApp(db);

    const before = await app.request('/api/projects/p1');
    const beforeBody = (await before.json()) as { data: Record<string, unknown> };
    expect(beforeBody.data.hasWebhookSecret).toBe(false);
    expect(beforeBody.data.webhookSecret).toBeUndefined();

    await app.request('/api/projects/p1/webhook-secret', { method: 'POST' });

    const after = await app.request('/api/projects/p1');
    const afterBody = (await after.json()) as { data: Record<string, unknown> };
    expect(afterBody.data.hasWebhookSecret).toBe(true);
    expect(afterBody.data.webhookSecret).toBeUndefined();
  });
});
