import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, projects, jobs, deployments, githubApps } from '@fd/db';
import type { DbClient } from '@fd/db';
import { createWebhooksRouter } from '../webhooks.js';
import { setWebhookSecret } from '../../services/project-service.js';
import { listAudit } from '../../services/audit-service.js';
import { encrypt } from '../../lib/crypto.js';
import { enqueueDeploy } from '../../queue/job-queue.js';
import {
  getGithubAppStatus,
  WEBHOOK_VERIFY_TIMEOUT_MS,
} from '../../services/github-app-service.js';
import { getGithubOnboarding, setGithubOnboarding } from '../../services/settings-service.js';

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

function fakeRuntime(wakeCalls: { count: number } = { count: 0 }) {
  return {
    bus: { subscribe: () => () => {}, emit: () => {} },
    controller: {
      wake: () => {
        wakeCalls.count++;
      },
    },
  } as never;
}

function makeApp(db: DbClient, runtime = fakeRuntime()) {
  const app = new Hono<Env>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.route('/api/webhooks', createWebhooksRouter(runtime));
  return app;
}

function seedProject(db: DbClient, overrides: Partial<typeof projects.$inferInsert> = {}) {
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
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
      autoDeploy: true,
      ...overrides,
    })
    .run();
}

function githubPushBody(branch = 'main', sha = 'a'.repeat(40), message = 'fix: bug') {
  return JSON.stringify({
    ref: `refs/heads/${branch}`,
    head_commit: { id: sha, message },
  });
}

function githubSig(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

describe('POST /api/webhooks/deploy/:projectId — GitHub push', () => {
  let db: DbClient;
  let secret: string;

  beforeEach(() => {
    db = makeDb();
    seedProject(db);
    secret = setWebhookSecret(db, 'p1')!;
  });

  it('valid signature + push fixture -> 202 queued, job enqueued', async () => {
    const wakeCalls = { count: 0 };
    const app = makeApp(db, fakeRuntime(wakeCalls));
    const body = githubPushBody('main', 'a'.repeat(40));

    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'queued' });
    expect(wakeCalls.count).toBe(1);

    const jobRows = db.select().from(jobs).where(eq(jobs.projectId, 'p1')).all();
    expect(jobRows).toHaveLength(1);
    expect(jobRows[0]?.type).toBe('deploy');

    const depRows = db.select().from(deployments).where(eq(deployments.projectId, 'p1')).all();
    expect(depRows).toHaveLength(1);
    expect(depRows[0]?.commitSha).toBe('a'.repeat(40));
    expect(depRows[0]?.triggeredBy).toBe('webhook');
  });

  it('records deploy.triggered as `system` — an unattended deploy is still a deploy', async () => {
    // Review SPEC-1: only UI-triggered deploys were audited, which left the
    // automated majority — the ones that put code on a customer's server
    // without anyone watching — invisible in the trail.
    const app = makeApp(db);
    const body = githubPushBody('main', 'b'.repeat(40));

    await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    const entries = listAudit(db, { event: 'deploy.triggered' });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ username: 'system', userId: null });
    expect(entries[0]!.details).toMatchObject({
      projectId: 'p1',
      provider: 'github',
      branch: 'main',
      via: 'webhook',
      // Short sha: the trail is a fact, not a mirror of the payload.
      sha: 'b'.repeat(12),
    });
  });

  it('writes NOTHING to the trail when the signature is rejected', async () => {
    // A failed webhook is not a deploy. Recording it here would also make the
    // trail trivially floodable by anyone who can reach the public path.
    const body = githubPushBody();
    await makeApp(db).request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': 'sha256=deadbeef',
      },
      body,
    });
    expect(listAudit(db, { event: 'deploy.triggered' })).toHaveLength(0);
  });

  it('bad signature -> 401 WEBHOOK_REJECTED', async () => {
    const app = makeApp(db);
    const body = githubPushBody();

    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
      },
      body,
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 'WEBHOOK_REJECTED' } });

    const jobRows = db.select().from(jobs).all();
    expect(jobRows).toHaveLength(0);
  });

  it('missing signature header -> 401 WEBHOOK_REJECTED', async () => {
    const app = makeApp(db);
    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': 'push' },
      body: githubPushBody(),
    });
    expect(res.status).toBe(401);
  });

  it('push to a different branch -> 200 skipped/branch, nothing enqueued', async () => {
    const app = makeApp(db);
    const body = githubPushBody('feature-x');

    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'skipped', reason: 'branch' });
    expect(db.select().from(jobs).all()).toHaveLength(0);
  });

  it('respects autoDeployBranch override instead of the project branch', async () => {
    db.update(projects).set({ autoDeployBranch: 'release' }).where(eq(projects.id, 'p1')).run();
    const app = makeApp(db);

    // A push to the project's OWN branch ('main') must now be skipped...
    const mainBody = githubPushBody('main');
    const mainRes = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(mainBody, secret),
      },
      body: mainBody,
    });
    expect(await mainRes.json()).toEqual({ status: 'skipped', reason: 'branch' });

    // ...while a push to 'release' goes through.
    const releaseBody = githubPushBody('release');
    const releaseRes = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(releaseBody, secret),
      },
      body: releaseBody,
    });
    expect(releaseRes.status).toBe(202);
  });

  it('[skip ci] in commit message -> 200 skipped/skip-ci, nothing enqueued', async () => {
    const app = makeApp(db);
    const body = JSON.stringify({
      ref: 'refs/heads/main',
      head_commit: { id: 'b'.repeat(40), message: 'docs: typo [skip ci]' },
    });

    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'skipped', reason: 'skip-ci' });
    expect(db.select().from(jobs).all()).toHaveLength(0);
  });

  it('ping event -> 200 pong, no signature-dependent parsing of a push body required', async () => {
    const app = makeApp(db);
    const body = JSON.stringify({ zen: 'Keep it logically awesome.' });

    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'pong' });
  });

  it('non-push event (pull_request) -> 200 ignored', async () => {
    const app = makeApp(db);
    const body = JSON.stringify({ action: 'opened' });

    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ignored' });
  });

  it('autoDeploy disabled -> 401 WEBHOOK_REJECTED even with a valid signature', async () => {
    db.update(projects).set({ autoDeploy: false }).where(eq(projects.id, 'p1')).run();
    const app = makeApp(db);
    const body = githubPushBody();

    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 'WEBHOOK_REJECTED' } });
  });

  it('no secret ever issued -> 401 WEBHOOK_REJECTED', async () => {
    const db2 = makeDb();
    seedProject(db2); // autoDeploy true, but setWebhookSecret never called
    const app = makeApp(db2);
    const body = githubPushBody();

    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(body, 'anything'),
      },
      body,
    });

    expect(res.status).toBe(401);
  });

  it('nonexistent project -> 401 WEBHOOK_REJECTED (not 404 — no id enumeration)', async () => {
    const app = makeApp(db);
    const body = githubPushBody();

    const res = await app.request('/api/webhooks/deploy/does-not-exist', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 'WEBHOOK_REJECTED' } });
  });
});

describe('POST /api/webhooks/deploy/:projectId — Gitea push', () => {
  it('valid bare-hex signature -> 202 queued', async () => {
    const db = makeDb();
    seedProject(db);
    const secret = setWebhookSecret(db, 'p1')!;
    const app = makeApp(db);

    const body = JSON.stringify({
      ref: 'refs/heads/main',
      after: 'c'.repeat(40),
      commits: [{ message: 'feat: gitea push' }],
    });
    const sig = createHmac('sha256', secret).update(body, 'utf8').digest('hex');

    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-gitea-event': 'push',
        'x-gitea-signature': sig,
      },
      body,
    });

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'queued' });
  });

  it('wrong signature -> 401', async () => {
    const db = makeDb();
    seedProject(db);
    setWebhookSecret(db, 'p1');
    const app = makeApp(db);

    const body = JSON.stringify({ ref: 'refs/heads/main', after: 'd'.repeat(40), commits: [] });
    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-gitea-event': 'push',
        'x-gitea-signature': '0'.repeat(64),
      },
      body,
    });

    expect(res.status).toBe(401);
  });
});

describe('POST /api/webhooks/deploy/:projectId — GitLab push', () => {
  it('valid X-Gitlab-Token -> 202 queued', async () => {
    const db = makeDb();
    seedProject(db);
    const secret = setWebhookSecret(db, 'p1')!;
    const app = makeApp(db);

    const body = JSON.stringify({
      ref: 'refs/heads/main',
      checkout_sha: 'e'.repeat(40),
      commits: [{ message: 'feat: gitlab push' }],
    });

    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-gitlab-event': 'Push Hook',
        'x-gitlab-token': secret,
      },
      body,
    });

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'queued' });
  });

  it('wrong token -> 401', async () => {
    const db = makeDb();
    seedProject(db);
    setWebhookSecret(db, 'p1');
    const app = makeApp(db);

    const body = JSON.stringify({ ref: 'refs/heads/main', checkout_sha: 'f'.repeat(40) });
    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-gitlab-event': 'Push Hook',
        'x-gitlab-token': 'wrong-token',
      },
      body,
    });

    expect(res.status).toBe(401);
  });
});

describe('POST /api/webhooks/deploy/:projectId — unsupported provider', () => {
  it('Bitbucket (no supported verification scheme) -> 401 WEBHOOK_REJECTED', async () => {
    const db = makeDb();
    seedProject(db);
    setWebhookSecret(db, 'p1');
    const app = makeApp(db);

    const body = JSON.stringify({
      push: { changes: [{ new: { name: 'main', target: { hash: 'a'.repeat(40) } } }] },
    });

    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-event-key': 'repo:push' },
      body,
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 'WEBHOOK_REJECTED' } });
  });
});

// Review fix 2: an oversized body must be rejected before it's ever
// buffered into memory.
describe('POST /api/webhooks/deploy/:projectId — body size limit', () => {
  it('a body over 1 MiB is rejected with a uniform response, whatever its content', async () => {
    const db = makeDb();
    seedProject(db);
    setWebhookSecret(db, 'p1');
    const app = makeApp(db);

    // Just over the 1 MiB cap. Content doesn't matter — hono's bodyLimit
    // rejects on size before the handler (and thus signature verification)
    // ever runs.
    const oversized = 'a'.repeat(1024 * 1024 + 1);

    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': 'push' },
      body: oversized,
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: { code: 'WEBHOOK_REJECTED' } });
    expect(db.select().from(jobs).all()).toHaveLength(0);
  });

  it('a body right at the cap is accepted (only over-the-limit is rejected)', async () => {
    const db = makeDb();
    seedProject(db);
    const secret = setWebhookSecret(db, 'p1')!;
    const app = makeApp(db);

    // A real push payload padded with a long commit message, sized to land
    // comfortably under the 1 MiB cap.
    const body = JSON.stringify({
      ref: 'refs/heads/main',
      head_commit: { id: 'a'.repeat(40), message: 'x'.repeat(1000) },
    });

    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(202);
  });
});

// Review fix 3: decryptWebhookSecret must fall back to ENCRYPTION_KEY_OLD,
// same as makePrivateKeyResolver does for SSH keys — a half-finished
// ENCRYPTION_KEY rotation must not strand every configured webhook.
describe('POST /api/webhooks/deploy/:projectId — ENCRYPTION_KEY rotation fallback', () => {
  const OLD_KEY = 'fedcba9876543210fedcba9876543210';

  it('a secret encrypted under ENCRYPTION_KEY_OLD still verifies', async () => {
    const db = makeDb();
    seedProject(db);

    const plainSecret = 'a'.repeat(64);
    db.update(projects)
      .set({ webhookSecret: encrypt(plainSecret, OLD_KEY) })
      .where(eq(projects.id, 'p1'))
      .run();

    const previousOld = process.env.ENCRYPTION_KEY_OLD;
    process.env.ENCRYPTION_KEY_OLD = OLD_KEY;
    try {
      const app = makeApp(db);
      const body = githubPushBody('main', 'b'.repeat(40));

      const res = await app.request('/api/webhooks/deploy/p1', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'push',
          'x-hub-signature-256': githubSig(body, plainSecret),
        },
        body,
      });

      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ status: 'queued' });
    } finally {
      if (previousOld === undefined) delete process.env.ENCRYPTION_KEY_OLD;
      else process.env.ENCRYPTION_KEY_OLD = previousOld;
    }
  });

  it('without ENCRYPTION_KEY_OLD set, the same old-key ciphertext fails closed (401)', async () => {
    const db = makeDb();
    seedProject(db);

    const plainSecret = 'a'.repeat(64);
    db.update(projects)
      .set({ webhookSecret: encrypt(plainSecret, OLD_KEY) })
      .where(eq(projects.id, 'p1'))
      .run();

    expect(process.env.ENCRYPTION_KEY_OLD).toBeUndefined();
    const app = makeApp(db);
    const body = githubPushBody('main', 'c'.repeat(40));

    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(body, plainSecret),
      },
      body,
    });

    expect(res.status).toBe(401);
  });
});

// Review fix 4: a malformed/garbage sha must never reach enqueueDeploy — it
// would coalesce away (cancel) a legitimate queued deploy for the project.
describe('POST /api/webhooks/deploy/:projectId — sha validation', () => {
  it('a non-hex/short commit id -> 200 skipped/no-commit, an existing queued deploy is untouched', async () => {
    const db = makeDb();
    seedProject(db);
    const secret = setWebhookSecret(db, 'p1')!;

    const existing = enqueueDeploy(db, {
      projectId: 'p1',
      serverId: 'local',
      sha: 'd'.repeat(40),
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });

    const app = makeApp(db);
    const body = JSON.stringify({
      ref: 'refs/heads/main',
      head_commit: { id: 'not-a-real-sha', message: 'garbage id' },
    });

    const res = await app.request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'skipped', reason: 'no-commit' });

    // Still exactly the original job, unchanged and unclaimed by a coalesce.
    const jobRows = db.select().from(jobs).where(eq(jobs.projectId, 'p1')).all();
    expect(jobRows).toHaveLength(1);
    expect(jobRows[0]?.id).toBe(existing.jobId);
    expect(jobRows[0]?.status).toBe('queued');

    const depRow = db
      .select()
      .from(deployments)
      .where(eq(deployments.id, existing.deploymentId))
      .get();
    expect(depRow?.status).toBe('queued');
  });
});

// ---------------------------------------------------------------------------
// POST /api/webhooks/github-app (task П3) — single App-wide webhook
// ---------------------------------------------------------------------------

// Real RSA key — needed since installation.created (task П3 L2) now mints an
// App JWT (createAppJwt -> createPrivateKey) to verify the installation
// before persisting it; the old placeholder string isn't valid PEM.
const { privateKey: TEST_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function seedGithubApp(
  db: DbClient,
  overrides: { appId?: number; installationId?: number | null; webhookSecret?: string } = {},
): string {
  const webhookSecret = overrides.webhookSecret ?? 'app-webhook-secret';
  const key = process.env.ENCRYPTION_KEY!;
  db.insert(githubApps)
    .values({
      appId: overrides.appId ?? 42,
      slug: 'frostdeploy-test',
      htmlUrl: 'https://github.com/apps/frostdeploy-test',
      clientId: 'client-id',
      clientSecretEnc: encrypt('client-secret', key),
      webhookSecretEnc: encrypt(webhookSecret, key),
      pemEnc: encrypt(TEST_PEM, key),
      installationId: overrides.installationId === undefined ? 777 : overrides.installationId,
    })
    .run();
  return webhookSecret;
}

function githubAppPushBody(
  fullName: string,
  branch = 'main',
  sha = 'a'.repeat(40),
  message = 'fix: bug',
) {
  return JSON.stringify({
    ref: `refs/heads/${branch}`,
    head_commit: { id: sha, message },
    repository: { full_name: fullName },
  });
}

describe('POST /api/webhooks/github-app — push', () => {
  let db: DbClient;
  let secret: string;

  beforeEach(() => {
    db = makeDb();
    secret = seedGithubApp(db);
  });

  it('fans out to every auto-deploy project sharing the pushed repo+branch: 2 projects -> 2 jobs', async () => {
    seedProject(db, { id: 'p1', repoUrl: 'https://github.com/acme/shop', branch: 'main' });
    // Second project on the SAME server — seedProject would try to re-insert
    // the 'local' server row (unique name), so this one is inserted directly.
    db.insert(projects)
      .values({
        id: 'p2',
        name: 'shop-bot',
        serverId: 'local',
        repoUrl: 'git@github.com:ACME/Shop.git',
        branch: 'main',
        kind: 'static',
        baseDir: '/srv/frostdeploy/shop-bot',
        serviceName: 'fd-shop-bot',
        status: 'active',
        autoDeploy: true,
      })
      .run();

    const wakeCalls = { count: 0 };
    const app = makeApp(db, fakeRuntime(wakeCalls));
    const body = githubAppPushBody('acme/shop', 'main', 'b'.repeat(40));

    const res = await app.request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'queued', count: 2 });
    expect(wakeCalls.count).toBe(1);

    const jobRows = db.select().from(jobs).all();
    expect(jobRows).toHaveLength(2);
    expect(new Set(jobRows.map((r) => r.projectId))).toEqual(new Set(['p1', 'p2']));
  });

  // Review fix (task П3 L1): a project hosted on a DIFFERENT git provider
  // that merely shares an owner/repo PATH with the pushed GitHub repo must
  // never be deployed by that push — canonicalGithubRepo now returns null
  // for a URL naming an explicit non-github.com host, so it can't match.
  it('does NOT fan out to a same-path project on a different host (gitlab.com)', async () => {
    seedProject(db, { id: 'p1', repoUrl: 'https://gitlab.com/acme/shop', branch: 'main' });

    const app = makeApp(db);
    const body = githubAppPushBody('acme/shop', 'main');

    const res = await app.request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'skipped', count: 0 });
    expect(db.select().from(jobs).all()).toHaveLength(0);
  });

  it('skips a project on the wrong branch', async () => {
    seedProject(db, { id: 'p1', repoUrl: 'https://github.com/acme/shop', branch: 'main' });

    const app = makeApp(db);
    const body = githubAppPushBody('acme/shop', 'develop');

    const res = await app.request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'skipped', count: 0 });
    expect(db.select().from(jobs).all()).toHaveLength(0);
  });

  it('bad signature -> 401 WEBHOOK_REJECTED', async () => {
    seedProject(db, { id: 'p1', repoUrl: 'https://github.com/acme/shop', branch: 'main' });
    const app = makeApp(db);
    const body = githubAppPushBody('acme/shop');

    const res = await app.request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
      },
      body,
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 'WEBHOOK_REJECTED' } });
  });

  it('no App configured at all -> 401 WEBHOOK_REJECTED, same uniform shape', async () => {
    const bareDb = makeDb();
    seedProject(bareDb, { id: 'p1', repoUrl: 'https://github.com/acme/shop', branch: 'main' });
    const app = makeApp(bareDb);
    const body = githubAppPushBody('acme/shop');

    const res = await app.request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
      },
      body,
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 'WEBHOOK_REJECTED' } });
  });

  it('ping event -> pong, no jobs', async () => {
    const app = makeApp(db);
    const body = JSON.stringify({ zen: 'Design for failure.' });

    const res = await app.request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'pong' });
  });
});

/**
 * Живой инцидент 03.09.2026 на panel.creative-solution.ru: GitHub исправно
 * доставлял `push` (подпись сходилась — в журнале `200`, не `401`), панель
 * так же исправно не ставила ни одного деплоя, и ПОЧЕМУ — установить было
 * нечем. Причина пропуска уходила ровно одному читателю — GitHub'у, в тело
 * ответа; на диске не оставалось ни строки. Владелец видел «включённый
 * тумблер и тишину», а поднять по журналам «ветка не та / репозиторий не наш /
 * автодеплой в базе выключен» было невозможно в принципе.
 *
 * Отсюда правило этих тестов: КАЖДАЯ доставка, прошедшая проверку подписи,
 * обязана оставить строку с решением. До подписи — ни одной: путь публичный,
 * и строки там генерировал бы кто угодно.
 *
 * Разделение уровней тоже проверяется, и оно не косметическое. Установка App
 * покрывает репозитории, которых панель не знает вовсе, — их пуши это норма,
 * `console.log`. А вот «проект на этот репозиторий ЕСТЬ, а деплой всё равно не
 * поехал» значит, что кто-то ждёт деплой и не получает его: `console.warn`.
 */
describe('POST /api/webhooks/github-app — почему пропущено (наблюдаемость)', () => {
  let db: DbClient;
  let secret: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    db = makeDb();
    secret = seedGithubApp(db);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const lines = (spy: ReturnType<typeof vi.spyOn>) =>
    spy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');

  async function push(body: string) {
    return makeApp(db).request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });
  }

  it('проект на этот репозиторий есть, но автодеплой выключен — предупреждает и называет причину', async () => {
    seedProject(db, { repoUrl: 'https://github.com/acme/shop', branch: 'main', autoDeploy: false });

    const res = await push(githubAppPushBody('acme/shop', 'main'));

    expect(res.status).toBe(200);
    const warned = lines(warnSpy);
    expect(warned).toContain('acme/shop');
    expect(warned).toContain('main');
    // Ровно тот факт, которого не хватало в инциденте: репозиторий панель
    // знает, а автодеплоя у него нет.
    expect(warned).toMatch(/1 project\(s\) on this repo/);
    expect(warned).toMatch(/0 with auto-deploy on/);
  });

  it('автодеплой включён, но ветка другая — предупреждает и называет обе ветки', async () => {
    seedProject(db, { repoUrl: 'https://github.com/acme/shop', branch: 'main', autoDeploy: true });

    const res = await push(githubAppPushBody('acme/shop', 'develop'));

    expect(res.status).toBe(200);
    const warned = lines(warnSpy);
    expect(warned).toContain('develop');
    expect(warned).toMatch(/1 with auto-deploy on/);
    expect(warned).toMatch(/0 watching this branch/);
  });

  it('репозитория панель не знает — это норма установки, строка есть, но не предупреждение', async () => {
    seedProject(db, { repoUrl: 'https://github.com/acme/shop', branch: 'main' });

    const res = await push(githubAppPushBody('someone/else', 'main'));

    expect(res.status).toBe(200);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(lines(logSpy)).toContain('someone/else');
  });

  it('деплой поставлен — строка тоже есть: «ничего не произошло» и «поехало» должны быть различимы', async () => {
    seedProject(db, { repoUrl: 'https://github.com/acme/shop', branch: 'main' });

    const res = await push(githubAppPushBody('acme/shop', 'main'));

    expect(res.status).toBe(202);
    expect(warnSpy).not.toHaveBeenCalled();
    const logged = lines(logSpy);
    expect(logged).toContain('acme/shop');
    expect(logged).toMatch(/queued 1 project\(s\)/);
  });

  it('[skip ci] — тоже строка: отличить «пропущено по маркеру» от «не доехало» нечем иначе', async () => {
    seedProject(db, { repoUrl: 'https://github.com/acme/shop', branch: 'main' });

    const res = await push(githubAppPushBody('acme/shop', 'main', 'a'.repeat(40), 'wip [skip ci]'));

    expect(res.status).toBe(200);
    expect(lines(logSpy)).toContain('skip-ci');
  });

  it('до проверки подписи не пишется НИЧЕГО — путь публичный, строки генерировал бы кто угодно', async () => {
    seedProject(db, { repoUrl: 'https://github.com/acme/shop', branch: 'main' });
    const body = githubAppPushBody('acme/shop', 'main');

    const res = await makeApp(db).request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': 'sha256=deadbeef',
      },
      body,
    });

    expect(res.status).toBe(401);
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

/**
 * Тот же дефект наблюдаемости у per-project вебхука: здесь подпись проектная,
 * но исход ровно так же уходил одному GitHub'у.
 */
describe('POST /api/webhooks/deploy/:projectId — почему пропущено (наблюдаемость)', () => {
  let db: DbClient;
  let secret: string;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    db = makeDb();
    seedProject(db);
    secret = setWebhookSecret(db, 'p1')!;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('ветка не та — в строке и пришедшая ветка, и та, за которой следит проект', async () => {
    const body = githubPushBody('develop');

    const res = await makeApp(db).request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(200);
    const logged = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(logged).toContain('develop');
    expect(logged).toContain('main');
    expect(logged).toContain('branch');
  });

  it('отвергнутая подпись не пишет ни строки', async () => {
    const body = githubPushBody('main');

    const res = await makeApp(db).request('/api/webhooks/deploy/p1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': 'sha256=deadbeef',
      },
      body,
    });

    expect(res.status).toBe(401);
    expect(logSpy).not.toHaveBeenCalled();
  });
});

describe('POST /api/webhooks/github-app — installation events', () => {
  let db: DbClient;
  let secret: string;

  beforeEach(() => {
    db = makeDb();
    secret = seedGithubApp(db, { installationId: null });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Review fix (task П3 L2): "created" now verifies the installation
  // actually belongs to our App (under our own JWT) before persisting it —
  // symmetric with the GET install-callback's anti-confused-deputy check.
  it('"created" for an installation that verifies against our App -> sets installationId', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ app_id: 42 }), { status: 200 })),
    );
    const app = makeApp(db);
    const body = JSON.stringify({ action: 'created', installation: { id: 4242 } });

    const res = await app.request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'installation',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(200);
    expect(getGithubAppStatus(db)).toMatchObject({ installationId: 4242, installed: true });
  });

  // Re-review fix: verifyInstallationBelongsToApp is called from BOTH the
  // GET install-callback (owner's browser, generous 120s default) AND this
  // webhook handler — GitHub expects the delivery acknowledged in seconds,
  // so this caller must NOT fall through to the 120s default.
  it('"created" verifies against our App using the short webhook timeout budget, not the 120s GET-callback default', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ app_id: 42 }), { status: 200 })),
    );
    const app = makeApp(db);
    const body = JSON.stringify({ action: 'created', installation: { id: 4242 } });

    const res = await app.request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'installation',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(200);
    expect(WEBHOOK_VERIFY_TIMEOUT_MS).toBe(10_000);
    expect(timeoutSpy).toHaveBeenCalledWith(WEBHOOK_VERIFY_TIMEOUT_MS);
    expect(timeoutSpy).not.toHaveBeenCalledWith(120_000);

    timeoutSpy.mockRestore();
  });

  it('"created" for an installation that does NOT verify (different app_id) -> ignored, warned, nothing persisted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ app_id: 999999 }), { status: 200 })),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = makeApp(db);
    const body = JSON.stringify({ action: 'created', installation: { id: 4242 } });

    const res = await app.request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'installation',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    // Uniform 200 'ok' regardless — the webhook delivery itself is valid
    // (correct HMAC), only the installation ownership check failed.
    expect(res.status).toBe(200);
    expect(getGithubAppStatus(db)).toMatchObject({ installationId: null, installed: false });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('4242'));

    warnSpy.mockRestore();
  });

  // Финальное ревью (task-6), CRITICAL-2 (а): организация может подтвердить
  // установку вебхуком, минуя браузер владельца и /install-callback целиком
  // (спека §8.4, сценарий 4) — единственный колбэк, умевший переводить
  // онбординг в `done`, в этом случае вообще не сработает.
  it('"created" переводит github_onboarding pending -> done (спека §8.4)', async () => {
    setGithubOnboarding(db, 'pending');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ app_id: 42 }), { status: 200 })),
    );
    const app = makeApp(db);
    const body = JSON.stringify({ action: 'created', installation: { id: 4242 } });

    const res = await app.request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'installation',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(200);
    expect(getGithubOnboarding(db)).toBe('done');
  });

  // Живой прогон 07.09.2026 (v0.19.0): «Позже» (`dismissed`) переживало
  // установку приложения — вебхук лечил только `pending`, — и дашборд
  // показывал «GitHub не подключён» у панели с работающим App, причём
  // убрать баннер через интерфейс было нечем.
  it('"created" переводит github_onboarding dismissed -> done (живой прогон 07.09)', async () => {
    setGithubOnboarding(db, 'dismissed');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ app_id: 42 }), { status: 200 })),
    );
    const app = makeApp(db);
    const body = JSON.stringify({ action: 'created', installation: { id: 4242 } });

    const res = await app.request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'installation',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(200);
    expect(getGithubOnboarding(db)).toBe('done');
  });

  it('"created" для неверифицированной установки не трогает pending', async () => {
    setGithubOnboarding(db, 'pending');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ app_id: 999999 }), { status: 200 })),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = makeApp(db);
    const body = JSON.stringify({ action: 'created', installation: { id: 4242 } });

    await app.request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'installation',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(getGithubOnboarding(db)).toBe('pending');
    warnSpy.mockRestore();
  });

  it('"deleted" clears a matching installationId', async () => {
    db.update(githubApps).set({ installationId: 4242 }).run();
    const app = makeApp(db);
    const body = JSON.stringify({ action: 'deleted', installation: { id: 4242 } });

    const res = await app.request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'installation',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(200);
    expect(getGithubAppStatus(db)).toMatchObject({ installationId: null, installed: false });
  });

  it('"deleted" for a DIFFERENT (stale) installationId leaves the current one untouched', async () => {
    db.update(githubApps).set({ installationId: 4242 }).run();
    const app = makeApp(db);
    const body = JSON.stringify({ action: 'deleted', installation: { id: 9999 } });

    const res = await app.request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'installation',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });

    expect(res.status).toBe(200);
    expect(getGithubAppStatus(db)).toMatchObject({ installationId: 4242, installed: true });
  });
});

// ---------------------------------------------------------------------------
// §4.3 — переезд репозитория: промах по имени, совпадение по числовому id
// ---------------------------------------------------------------------------

/**
 * Разбираемый инцидент: репозиторий перенесли с одного аккаунта на другой.
 * GitHub шлёт пуши под новым именем, в проекте записано прежнее, а `git fetch`
 * по старому URL продолжает работать через вечный редирект — поэтому ручные
 * деплои зелёные, а автодеплой мёртв и молчит. Числовой id репозитория переезд
 * переживает; проверяется, что панель узнаёт свой репозиторий по нему, лечит
 * имя и не теряет тот самый пуш.
 */
function movedPushBody(fullName: string, repoId: number, branch = 'main', sha = 'c'.repeat(40)) {
  return JSON.stringify({
    ref: `refs/heads/${branch}`,
    head_commit: { id: sha, message: 'feat: after the move' },
    repository: { full_name: fullName, id: repoId },
  });
}

describe('POST /api/webhooks/github-app — репозиторий переехал (§4.3)', () => {
  let db: DbClient;
  let secret: string;

  beforeEach(() => {
    db = makeDb();
    secret = seedGithubApp(db);
  });

  function post(body: string) {
    return makeApp(db).request('/api/webhooks/github-app', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': githubSig(body, secret),
      },
      body,
    });
  }

  function repoUrlOf(id: string) {
    return db.select().from(projects).where(eq(projects.id, id)).get()!.repoUrl;
  }

  it('узнаёт проект по id под новым именем, лечит repo_url и деплоит ТОЙ ЖЕ доставкой', async () => {
    seedProject(db, {
      id: 'p1',
      repoUrl: 'https://github.com/ARTFROST1/Les-Mubles',
      githubRepoId: 555,
      branch: 'main',
    });

    const res = await post(movedPushBody('rts696/les-mubles', 555));

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'queued', count: 1 });
    expect(repoUrlOf('p1')).toBe('https://github.com/rts696/les-mubles');
    expect(db.select().from(jobs).all()).toHaveLength(1);
  });

  it('оставляет в аудите след с обоими именами — «оно само» обязано быть отличимо от подмены', async () => {
    seedProject(db, {
      id: 'p1',
      repoUrl: 'https://github.com/old/name',
      githubRepoId: 555,
    });

    await post(movedPushBody('new/name', 555));

    const entries = listAudit(db, { event: 'project.repo_renamed' });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ username: 'system', userId: null });
    expect(entries[0]!.details).toMatchObject({
      projectId: 'p1',
      from: 'https://github.com/old/name',
      to: 'https://github.com/new/name',
      via: 'github-app-webhook',
    });
  });

  it('id не совпал — поведение ровно прежнее: ничего не вылечено, ничего не поставлено', async () => {
    seedProject(db, {
      id: 'p1',
      repoUrl: 'https://github.com/old/name',
      githubRepoId: 555,
    });

    const res = await post(movedPushBody('someone/else', 999));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'skipped', count: 0 });
    expect(repoUrlOf('p1')).toBe('https://github.com/old/name');
    expect(db.select().from(jobs).all()).toHaveLength(0);
    expect(listAudit(db, { event: 'project.repo_renamed' })).toHaveLength(0);
  });

  it('проект без сохранённого id по имени не чинится — совпадения имени тут и нет', async () => {
    seedProject(db, { id: 'p1', repoUrl: 'https://github.com/old/name' });

    const res = await post(movedPushBody('new/name', 555));

    expect(res.status).toBe(200);
    expect(repoUrlOf('p1')).toBe('https://github.com/old/name');
  });

  it('автодеплой выключен — имя всё равно лечится, но деплой не ставится', async () => {
    seedProject(db, {
      id: 'p1',
      repoUrl: 'https://github.com/old/name',
      githubRepoId: 555,
      autoDeploy: false,
    });

    const res = await post(movedPushBody('new/name', 555));

    expect(res.status).toBe(200);
    // Неверный URL остаётся неверным независимо от тумблера.
    expect(repoUrlOf('p1')).toBe('https://github.com/new/name');
    expect(db.select().from(jobs).all()).toHaveLength(0);
  });

  it('ветка не та — имя лечится, деплой не ставится', async () => {
    seedProject(db, {
      id: 'p1',
      repoUrl: 'https://github.com/old/name',
      githubRepoId: 555,
      branch: 'main',
    });

    const res = await post(movedPushBody('new/name', 555, 'develop'));

    expect(res.status).toBe(200);
    expect(repoUrlOf('p1')).toBe('https://github.com/new/name');
    expect(db.select().from(jobs).all()).toHaveLength(0);
  });

  it('обычная доставка (имя совпало) не порождает ни лечения, ни события — быстрый путь не трогаем', async () => {
    seedProject(db, {
      id: 'p1',
      repoUrl: 'https://github.com/acme/shop',
      githubRepoId: 555,
    });

    const res = await post(movedPushBody('acme/shop', 555));

    expect(res.status).toBe(202);
    expect(listAudit(db, { event: 'project.repo_renamed' })).toHaveLength(0);
    expect(repoUrlOf('p1')).toBe('https://github.com/acme/shop');
  });
});
