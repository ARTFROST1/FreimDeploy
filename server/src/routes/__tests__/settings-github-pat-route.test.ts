import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { auditLog, users } from '@fd/db';
import type { DbClient } from '@fd/db';
import settingsRouter from '../settings.js';
import {
  getGithubPat,
  getGithubOnboarding,
  setGithubOnboarding,
} from '../../services/settings-service.js';
import * as githubAppService from '../../services/github-app-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

const MASK = '••••••••';

function makeApp(db: DbClient, role: 'owner' | 'operator' = 'owner') {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('*', withUser({ role }));
  app.route('/api/settings', settingsRouter);
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  // audit_log.user_id is a real FK — without the row behind `withUser`'s id,
  // recordAudit swallows a constraint failure and the trace silently vanishes.
  db.insert(users)
    .values({ id: 'test-user-id', username: 'owner', passwordHash: 'x', role: 'owner' })
    .run();
  return db;
}

/** Any PUT that carries a github_pat triggers a live validation call. */
function stubGithubValidation(ok = true) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: ok ? 200 : 401 })),
  );
}

async function savePat(app: ReturnType<typeof makeApp>, value: string) {
  return app.request('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ github_pat: value }),
  });
}

async function put(app: ReturnType<typeof makeApp>, body: Record<string, unknown>) {
  return app.request('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// QA F-8: the PAT field's eye toggled between the mask GET /api/settings
// returns and a locally re-masked copy of that same mask — it could never
// reveal anything. The env editor already had the pattern (GET
// /:id/env/reveal): one key, decrypted on demand, audited, never logged.
describe('GET /api/settings/github-pat/reveal', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns the decrypted token and records an audit entry (never the value)', async () => {
    const db = makeDb();
    const app = makeApp(db);
    stubGithubValidation();
    await savePat(app, 'ghp_secret_value');

    const res = await app.request('/api/settings/github-pat/reveal');
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ value: 'ghp_secret_value' });

    const rows = db.select().from(auditLog).all();
    const revealed = rows.filter((r) => r.event === 'github_pat.revealed');
    expect(revealed).toHaveLength(1);
    expect(JSON.stringify(revealed[0])).not.toContain('ghp_secret_value');
  });

  it('404s when no token is stored', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const res = await app.request('/api/settings/github-pat/reveal');
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('NOT_FOUND');
  });

  it('is closed to roles without manage_settings', async () => {
    const db = makeDb();
    const owner = makeApp(db);
    stubGithubValidation();
    await savePat(owner, 'ghp_secret_value');

    const res = await makeApp(db, 'operator').request('/api/settings/github-pat/reveal');
    expect(res.status).toBe(403);
  });
});

// QA F-9: the field only ever accepted a NEW value — a token could be replaced
// but never removed, so an owner who moved to a GitHub App had no way to stop
// storing a static credential.
describe('PUT /api/settings — clearing github_pat', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('removes the stored token on an empty value and says so', async () => {
    const db = makeDb();
    const app = makeApp(db);
    stubGithubValidation();
    await savePat(app, 'ghp_secret_value');
    expect(getGithubPat(db)).toBe('ghp_secret_value');

    const res = await savePat(app, '');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.githubPatCleared).toBe(true);
    // Nothing to validate — an empty field is not a rejected token.
    expect(body.data.githubToken).toBeUndefined();

    expect(getGithubPat(db)).toBeUndefined();

    const status = await (await app.request('/api/settings/github-status')).json();
    expect(status.data.pat.configured).toBe(false);
    expect(status.data.valid).toBeNull();
    expect(status.data.expiresAt).toBeNull();

    const reveal = await app.request('/api/settings/github-pat/reveal');
    expect(reveal.status).toBe(404);
  });

  // The masked placeholder GET /api/settings hands out must never be written
  // back over the real secret — the convention used to live only in the UI.
  it('ignores the masked placeholder instead of overwriting the real secret', async () => {
    const db = makeDb();
    const app = makeApp(db);
    stubGithubValidation();
    await savePat(app, 'ghp_secret_value');

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const res = await savePat(app, MASK);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.githubToken).toBeUndefined();
    expect(body.data.githubPatCleared).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getGithubPat(db)).toBe('ghp_secret_value');
  });
});

// QA F-7: /github-status answered `configured: Boolean(pat)`, so a panel with a
// working GitHub App installed on every repo still claimed GitHub was not
// configured (and the banner nagged about a token the owner had removed).
describe('GET /api/settings/github-status — combined App + PAT state', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports nothing configured on a fresh install', async () => {
    const db = makeDb();
    const res = await makeApp(db).request('/api/settings/github-status');
    expect((await res.json()).data).toEqual({
      configured: false,
      expiresAt: null,
      valid: null,
      pat: { configured: false },
      app: { configured: false, installed: false },
    });
  });

  it('reports configured when only the GitHub App is installed', async () => {
    vi.spyOn(githubAppService, 'getGithubAppStatus').mockReturnValue({
      configured: true,
      appId: 1,
      slug: 'fd-panel',
      htmlUrl: 'https://github.com/apps/fd-panel',
      installationId: 7,
      installed: true,
      onboarding: 'done',
    });

    const db = makeDb();
    const res = await makeApp(db).request('/api/settings/github-status');
    const data = (await res.json()).data;
    expect(data.configured).toBe(true);
    expect(data.app).toEqual({ configured: true, installed: true });
    expect(data.pat).toEqual({ configured: false });
  });

  it('reports an App that was created but never installed as not installed', async () => {
    vi.spyOn(githubAppService, 'getGithubAppStatus').mockReturnValue({
      configured: true,
      appId: 1,
      slug: 'fd-panel',
      htmlUrl: 'https://github.com/apps/fd-panel',
      installationId: null,
      installed: false,
      onboarding: 'done',
    });

    const db = makeDb();
    const res = await makeApp(db).request('/api/settings/github-status');
    const data = (await res.json()).data;
    expect(data.app).toEqual({ configured: true, installed: false });
    // Created-but-not-installed grants no access at all — not "configured".
    expect(data.configured).toBe(false);
  });
});

// Task 3: PUT /settings accepts github_onboarding as a state transition, and a
// PAT save advances a pending onboarding to `done` — but only when the token
// actually validates.
describe('PUT /api/settings — github_onboarding', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('github_onboarding принимает только три значения', async () => {
    const db = makeDb();
    const app = makeApp(db);

    expect((await put(app, { github_onboarding: 'dismissed' })).status).toBe(200);
    expect(getGithubOnboarding(db)).toBe('dismissed');

    expect((await put(app, { github_onboarding: 'whatever' })).status).toBe(400);
    expect(getGithubOnboarding(db)).toBe('dismissed');
  });

  it('валидный PAT переводит онбординг в done; негодный — не трогает', async () => {
    const db = makeDb();
    const app = makeApp(db);
    setGithubOnboarding(db, 'pending');

    stubGithubValidation(false);
    await savePat(app, 'ghp_bad');
    expect(getGithubOnboarding(db)).toBe('pending');

    stubGithubValidation(true);
    await savePat(app, 'ghp_ok');
    expect(getGithubOnboarding(db)).toBe('done');
  });
});
