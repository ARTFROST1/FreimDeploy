/**
 * Route-level E2E: setup → auth → create project → deploy via HTTP → SSE.
 *
 * Unlike v1 (which mocked every side effect), this runs the REAL pipeline
 * against a tmpdir: real git, real release dirs, real symlink swap. Only
 * GitHub commit listing is mocked (network) and sudo/systemctl/curl are
 * PATH-stubbed. Deep pipeline behavior is covered in
 * src/pipeline/__tests__/deploy-pipeline.e2e.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  chmodSync,
  readlinkSync,
  readFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { Hono } from 'hono';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
vi.mock('../../services/git-service.js', async () => {
  const actual = await vi.importActual<object>('../../services/git-service.js');
  return {
    ...actual,
    getCommits: vi.fn().mockResolvedValue([]),
    // Мастер настройки теперь проверяет токен запросом к GitHub (QA F-07) —
    // без заглушки этот тест ходил бы в сеть на каждом прогоне.
    validateGithubToken: vi
      .fn()
      .mockResolvedValue({ valid: true, status: 200, expiresAt: null, scopes: null }),
  };
});

import { createApi } from '../../routes/index.js';
import { initWorker, type WorkerRuntime } from '../../queue/worker-bootstrap.js';
import { errorHandler } from '../../middleware/error-handler.js';
import { authMiddleware } from '../../middleware/auth.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

let base: string;
let originRepo: string;
let savedPath: string;
let db: DbClient;
let sqlite: Database.Database;
let runtime: WorkerRuntime;
let app: Hono;
let cookie = '';
let callLog: string;

/** Everything the PATH stubs recorded since the marker returned by `mark()`. */
function mark(): number {
  return readFileSync(callLog, 'utf8').length;
}
function callsSince(from: number): string {
  return readFileSync(callLog, 'utf8').slice(from);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (cookie) headers.set('Cookie', cookie);
  if (init?.body) headers.set('Content-Type', 'application/json');
  const res = await app.request(path, { ...init, headers });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0]!;
  return res;
}

// Password must satisfy ADMIN_PASSWORD_MIN (14) — it guards root on every
// managed server, so the schema no longer accepts 8 characters.
const SETUP_PASSWORD = 'test-password-1234567';
const SETUP_TOKEN = 'e2e-setup-token-0123456789abcdef';

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), 'fd-route-e2e-'));
  process.env.ENCRYPTION_KEY = 'a'.repeat(64);
  process.env.SETUP_TOKEN = SETUP_TOKEN;
  process.env.FD_REQUIRE_POW = '0'; // PoW is covered in auth.integration.test.ts
  process.env.FD_BASE_DIR = join(base, 'apps');
  process.env.FD_UNIT_DIR = join(base, 'units');
  mkdirSync(join(base, 'units'), { recursive: true });

  // PATH stubs
  const stubDir = join(base, 'bin');
  mkdirSync(stubDir);
  callLog = join(base, 'calls.log');
  writeFileSync(callLog, '');
  process.env.FD_CALL_LOG = callLog;
  for (const [name, body] of [
    ['sudo', 'exec "$@"'],
    ['systemctl', 'exit 0'],
    // Stand-in for the root-owned validating helper (scripts/fd-install-unit).
    // The real one hardcodes /etc/systemd/system, so FD_UNIT_HELPER points here
    // and this honours FD_UNIT_DIR instead.
    [
      'fd-install-unit',
      'if [ "$1" = "--remove" ]; then rm -f "$FD_UNIT_DIR/$2.service"; exit 0; fi\nmkdir -p "$FD_UNIT_DIR"\ncat > "$FD_UNIT_DIR/$1.service"\nexit 0',
    ],
    ['fd-create-user', 'exit 0'],
    // Logged, because "did this change reach Caddy?" is the whole question for
    // the domain lifecycle below. `-s` (no f) is getServerIp's ifconfig.me call.
    [
      'curl',
      `echo "curl $@" >> "$FD_CALL_LOG"\n# applyCaddyConfig просит у curl код ответа через -w '%{http_code}' и читает\n# его со stdout (QA E-6/F-30: прежний -sf выбрасывал тело с ПРИЧИНОЙ отказа).\n# Заглушка обязана это эмулировать, иначе code окажется пустым и деплой\n# «упадёт» на ровном месте. Проверка идёт ПЕРВОЙ: у health-check и у\n# определения внешнего IP первый аргумент тоже -s.\nfor a in "$@"; do case "$a" in *http_code*) printf 200; exit 0 ;; esac; done\nif [ "$1" = "-s" ]; then echo 203.0.113.10; fi\nexit 0`,
    ],
  ] as const) {
    writeFileSync(join(stubDir, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(stubDir, name), 0o755);
  }
  savedPath = process.env.PATH!;
  process.env.PATH = `${stubDir}:${savedPath}`;
  process.env.FD_UNIT_HELPER = join(stubDir, 'fd-install-unit');
  process.env.FD_SYSTEMCTL_HELPER = 'systemctl';
  process.env.FD_USER_HELPER = join(stubDir, 'fd-create-user');

  // Origin repo with a static site + frostdeploy.json
  originRepo = join(base, 'origin');
  mkdirSync(originRepo);
  git(originRepo, 'init', '-b', 'main');
  git(originRepo, 'config', 'user.email', 't@t');
  git(originRepo, 'config', 'user.name', 't');
  writeFileSync(join(originRepo, 'page.txt'), 'obrazz page');
  writeFileSync(
    join(originRepo, 'frostdeploy.json'),
    JSON.stringify({
      kind: 'static',
      build: { command: 'mkdir -p dist && cp page.txt dist/index.html', install: 'none' },
    }),
  );
  git(originRepo, 'add', '-A');
  git(originRepo, 'commit', '-m', 'init');

  const conn = new Database(':memory:');
  conn.pragma('foreign_keys = ON');
  sqlite = conn;
  db = drizzle(conn, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });

  runtime = initWorker(db);

  app = new Hono();
  app.use('*', async (c, next) => {
    c.set('db' as never, db as never);
    c.set('sqlite' as never, sqlite as never);
    await next();
  });
  app.use('/api/*', authMiddleware);
  app.onError(errorHandler);
  app.route('/api', createApi(runtime));
});

afterAll(async () => {
  await runtime.controller.stop();
  process.env.PATH = savedPath;
  delete process.env.FD_UNIT_HELPER;
  delete process.env.FD_SYSTEMCTL_HELPER;
  delete process.env.FD_USER_HELPER;
  delete process.env.FD_BASE_DIR;
  delete process.env.FD_UNIT_DIR;
  rmSync(base, { recursive: true, force: true });
});

describe('route-level E2E', () => {
  let projectId: string;
  let sha: string;

  // Must run BEFORE the successful setup: once setup_completed is set the route
  // short-circuits with 409 and never reaches the token check.
  it('refuses setup without the one-time token', async () => {
    const res = await request('/api/settings/setup', {
      method: 'POST',
      body: JSON.stringify({
        password: SETUP_PASSWORD,
        githubPat: 'ghp_testtoken1234567890',
        platformDomain: 'panel.test.dev',
        setupToken: 'wrong-token',
      }),
    });
    expect(res.status).toBe(403);
  });

  it('completes first-run setup and authenticates', async () => {
    // POST /settings/setup is unauthenticated by necessity, so it is gated on a
    // one-time SETUP_TOKEN — without a gate, whoever reached a freshly installed
    // panel first became admin (AUDIT H-5).
    //
    // ВНИМАНИЕ (F-12): «install.sh пишет его в .env и печатает в баннере» —
    // НЕПРАВДА, и здесь это утверждение стояло дословно. Установщик токена не
    // пишет, мастер в UI его не умеет отправлять (поля нет), и в проде
    // работает ТОЛЬКО loopback-ветка. Здесь переменная выставлена вручную в
    // `beforeAll` этого набора, поэтому проверяется именно токенная ветка.
    // Разбор и цена — `server/src/routes/settings.ts` (~283) и замок
    // `scripts/__tests__/setup-token-contract.test.ts`.
    const setup = await request('/api/settings/setup', {
      method: 'POST',
      body: JSON.stringify({
        password: SETUP_PASSWORD,
        githubPat: 'ghp_testtoken1234567890',
        platformDomain: 'panel.test.dev',
        setupToken: SETUP_TOKEN,
      }),
    });
    expect(setup.status).toBe(200);

    const login = await request('/api/auth/login', {
      method: 'POST',
      // Имя обязательно с F-25 — пустое поле больше не означает `owner`.
      body: JSON.stringify({ username: 'owner', password: SETUP_PASSWORD }),
    });
    expect(login.status).toBe(200);
    expect(cookie).toContain('fd_session');
  });

  it('creates a project without allocating a port (static)', async () => {
    const res = await request('/api/projects', {
      method: 'POST',
      body: JSON.stringify({
        name: 'obrazz-test',
        repoUrl: 'https://github.com/test/obrazz',
        branch: 'main',
        framework: 'astro-static',
      }),
    });
    const body = (await res.json()) as {
      success: boolean;
      data: { id: string; kind: string; port: number | null; baseDir: string };
    };
    expect(res.status).toBe(201);
    expect(body.data.kind).toBe('static');
    expect(body.data.port).toBeNull();
    projectId = body.data.id;

    // Pre-seed src as a clone of the local origin so the pipeline's fetch works
    mkdirSync(body.data.baseDir, { recursive: true });
    execFileSync('git', ['clone', originRepo, join(body.data.baseDir, 'src')]);
    sha = git(originRepo, 'rev-parse', 'HEAD');
  });

  it('deploys through POST /:id/deploy and streams SSE to completion', async () => {
    const res = await request(`/api/projects/${projectId}/deploy`, {
      method: 'POST',
      body: JSON.stringify({ sha }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const text = await res.text();
    expect(text).toContain('BUILT'.replace('BUILT', 'complete')); // terminal SSE event arrived
    expect(text).toContain('Deploy successful');

    // Real filesystem effects
    const current = readlinkSync(join(process.env.FD_BASE_DIR!, 'obrazz-test', 'current'));
    expect(current).toContain('/releases/');
    expect(existsSync(join(current, 'dist', 'index.html'))).toBe(true);
  });

  it('records the deployment with logs in history', async () => {
    const list = await request(`/api/projects/${projectId}/deployments`);
    const body = (await list.json()) as {
      data: { items: Array<{ id: string; status: string; commitSha: string }> };
    };
    const success = body.data.items.find((d) => d.status === 'success');
    expect(success).toBeTruthy();
    expect(success!.commitSha).toBe(sha);

    const detail = await request(`/api/projects/${projectId}/deployments/${success!.id}`);
    const detailBody = (await detail.json()) as { data: { logs: string } };
    expect(detailBody.data.logs).toContain('Building release');
  });

  it('rejects rollback to an unknown SHA', async () => {
    const res = await request(`/api/projects/${projectId}/rollback/${'f'.repeat(40)}`, {
      method: 'POST',
    });
    expect(res.status).toBe(400);
  });

  // Caddy's config is meant to be a pure function of the DB, but only some of
  // the mutations re-applied it. Attaching a domain waited for someone to press
  // "проверить DNS"; detaching called removeRoute(), which deleted an @id the
  // rendered config never sets and so removed nothing at all; deleting a
  // project left every route it owned in place. Each one left Caddy holding a
  // config the DB no longer described — invisible from inside the panel.
  describe('domain lifecycle re-applies the Caddy config', () => {
    it('routes a domain the moment it is attached', async () => {
      const from = mark();
      const res = await request(`/api/projects/${projectId}/domain`, {
        method: 'PUT',
        body: JSON.stringify({ domain: 'shop.example.com' }),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).data.routed).toBe(true);
      expect(callsSince(from)).toContain('localhost:2019/load');
    });

    it('refuses a domain already attached to the project', async () => {
      const res = await request(`/api/projects/${projectId}/domain`, {
        method: 'PUT',
        body: JSON.stringify({ domain: 'shop.example.com' }),
      });
      expect(res.status).toBe(409);
    });

    it('verifies the domain it was asked about, not the primary one', async () => {
      await request(`/api/projects/${projectId}/domain`, {
        method: 'PUT',
        body: JSON.stringify({ domain: 'www.shop.example.com' }),
      });
      const res = await request(
        `/api/projects/${projectId}/dns-verify?domain=${encodeURIComponent('nope.example.org')}`,
        { method: 'POST' },
      );
      expect(res.status).toBe(400); // not attached to this project
    });

    it('releases a redirect whose target is detached, rather than stranding it', async () => {
      const redirect = await request(`/api/projects/${projectId}/domain/redirect`, {
        method: 'PATCH',
        body: JSON.stringify({
          domain: 'www.shop.example.com',
          redirectTo: 'shop.example.com',
          redirectStatus: 308,
        }),
      });
      expect(redirect.status).toBe(200);

      const from = mark();
      const removed = await request(
        `/api/projects/${projectId}/domain?domain=${encodeURIComponent('shop.example.com')}`,
        { method: 'DELETE' },
      );
      expect(removed.status).toBe(200);
      expect(callsSince(from)).toContain('localhost:2019/load');

      const addresses = await request(`/api/projects/${projectId}/addresses`);
      const body = (await addresses.json()) as {
        data: { custom: Array<{ domain: string; redirectTo: string | null }> };
      };
      expect(body.data.custom.map((d) => d.domain)).not.toContain('shop.example.com');
      const www = body.data.custom.find((d) => d.domain === 'www.shop.example.com');
      expect(www?.redirectTo).toBeNull(); // no longer bouncing visitors at nothing
    });

    it('drops the deleted project routes from Caddy', async () => {
      const from = mark();
      const res = await request(`/api/projects/${projectId}`, { method: 'DELETE' });
      expect(res.status).toBe(200);
      expect(callsSince(from)).toContain('localhost:2019/load');
    });
  });
});
