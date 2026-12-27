/**
 * Task П5: `GET /:id/certificates` (live TLS per bound domain, ROADMAP §3.3)
 * and `GET /:id/traffic` (daily access-log aggregate, ROADMAP §3.5).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects, trafficStats } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { CertificateInfo } from '@fd/shared';
import { withUser } from '../../__tests__/helpers/auth-context.js';
import { createProjectsRouter } from '../projects.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

const certificatesForDomainsMock = vi.fn<(domains: string[]) => Promise<CertificateInfo[]>>();
vi.mock('../../services/cert-service.js', () => ({
  certificatesForDomains: (domains: string[]) => certificatesForDomainsMock(domains),
}));

function fakeRuntime() {
  return {
    bus: { subscribe: () => () => {}, emit: () => {} },
    controller: { wake: () => {} },
  } as never;
}

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/projects', createProjectsRouter(fakeRuntime()));
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedProject(db: DbClient, name = 'demo'): { projectId: string; serverId: string } {
  const serverId = 'srv1';
  db.insert(servers)
    .values({ id: serverId, name: serverId, host: '203.0.113.10', isLocal: true })
    .onConflictDoNothing()
    .run();
  const project = db
    .insert(projects)
    .values({
      name,
      serverId,
      repoUrl: 'https://github.com/acme/demo',
      kind: 'static',
      baseDir: `/srv/frostdeploy/${name}`,
      serviceName: `fd-${name}`,
    })
    .returning({ id: projects.id })
    .get();
  return { projectId: project.id, serverId };
}

describe('GET /api/projects/:id/certificates', () => {
  // mockReset, not mockClear (П5 pattern tail): mockClear wipes the CALLS but
  // keeps queued `mockResolvedValueOnce` implementations, so a value a
  // previous test queued and never consumed is handed to the next one — the
  // failure looks like a bug in the route rather than leakage between tests.
  beforeEach(() => certificatesForDomainsMock.mockReset());

  it('returns a certificate per bound domain', async () => {
    const db = makeDb();
    const { projectId } = seedProject(db, 'certproj');
    certificatesForDomainsMock.mockResolvedValueOnce([
      {
        domain: 'certproj.example.test',
        ok: true,
        validTo: 'Sep 23 00:00:00 2026 GMT',
        daysLeft: 30,
        issuer: "Let's Encrypt",
      },
    ]);

    const app = makeApp(db);
    const res = await app.request(`/api/projects/${projectId}/certificates`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { certificates: CertificateInfo[] } };
    expect(body.data.certificates).toHaveLength(1);
    expect(body.data.certificates[0]!.daysLeft).toBe(30);
  });

  it('404s for a missing project without ever probing TLS', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const res = await app.request('/api/projects/does-not-exist/certificates');
    expect(res.status).toBe(404);
    expect(certificatesForDomainsMock).not.toHaveBeenCalled();
  });
});

// F-11 (review fix-wave 1): the old version of this test only checked
// `Array.isArray` against two rows seeded far outside any real window —
// it would have passed even if the route returned an empty array, or one
// with the wrong shape entirely. This seeds one row inside today's default
// 7-day window and one row well outside it, off the REAL clock, and asserts
// the actual field shape/values the UI (`TrafficCard`) reads.
function daysAgo(n: number): string {
  return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
}

describe('GET /api/projects/:id/traffic', () => {
  it('returns only rows inside the default 7-day window, with the full stat shape', async () => {
    const db = makeDb();
    const { projectId } = seedProject(db, 'trafficproj');
    db.insert(trafficStats)
      .values([
        {
          projectId,
          day: daysAgo(2),
          requests: 42,
          bytesOut: 4096,
          status2xx: 40,
          status4xx: 2,
          topPathsJson: JSON.stringify([{ path: '/', count: 42 }]),
        },
        { projectId, day: daysAgo(30), requests: 999 }, // outside the window
      ])
      .run();

    const app = makeApp(db);
    const res = await app.request(`/api/projects/${projectId}/traffic`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { stats: Array<Record<string, unknown>> };
    };

    expect(body.data.stats).toHaveLength(1);
    expect(body.data.stats[0]).toMatchObject({
      day: daysAgo(2),
      projectId,
      requests: 42,
      bytesOut: 4096,
      status2xx: 40,
      status4xx: 2,
      topPaths: [{ path: '/', count: 42 }],
    });
  });

  it('respects an explicit ?days= query param', async () => {
    const db = makeDb();
    const { projectId } = seedProject(db, 'trafficproj2');
    db.insert(trafficStats)
      .values({ projectId, day: daysAgo(5), requests: 7 })
      .run();

    const app = makeApp(db);

    const narrow = await app.request(`/api/projects/${projectId}/traffic?days=1`);
    expect(narrow.status).toBe(200);
    const narrowBody = (await narrow.json()) as { data: { stats: unknown[] } };
    expect(narrowBody.data.stats).toHaveLength(0); // 5 days ago is outside a 1-day window

    const wide = await app.request(`/api/projects/${projectId}/traffic?days=7`);
    const wideBody = (await wide.json()) as { data: { stats: unknown[] } };
    expect(wideBody.data.stats).toHaveLength(1); // but inside a 7-day one
  });

  it('rejects an out-of-range ?days=', async () => {
    const db = makeDb();
    const { projectId } = seedProject(db, 'trafficproj3');

    const app = makeApp(db);
    const res = await app.request(`/api/projects/${projectId}/traffic?days=999`);
    expect(res.status).toBe(400);
  });

  it('404s for a missing project', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const res = await app.request('/api/projects/does-not-exist/traffic');
    expect(res.status).toBe(404);
  });
});
