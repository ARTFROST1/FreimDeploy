import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects, services } from '@fd/db';
import type { DbClient } from '@fd/db';
import { setSetting, setEncryptedSetting } from '../settings-service.js';
import type { Executor } from '../../lib/executor/index.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

// Caddy re-apply is exercised by caddy-service.test.ts; here we only need
// enableCms to not attempt a real admin-API call over HTTP. portalDomainSite
// stays real (importActual) so getCmsStatus's URL derivation is genuine.
vi.mock('../caddy-service.js', async () => {
  const actual = await vi.importActual<object>('../caddy-service.js');
  return {
    ...actual,
    applyServerCaddyConfig: vi.fn(async () => {}),
  };
});

import {
  enableCms,
  disableCms,
  getCmsStatus,
  getPortalAdminToken,
  portalAdminFetch,
  syncPortalSiteUrls,
  syncPortalContentRoots,
  resolveProjectContentRoot,
  UNIT_CONTENT,
} from '../cms-service.js';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedLocalServer(db: DbClient, id = 'local') {
  db.insert(servers)
    .values({ id, name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
}

function makeExecutor() {
  const calls: { cmd: string; stdin?: string }[] = [];
  const executor: Executor = {
    target: 'local',
    // stdin is recorded here too: the unit body now travels over stdin to the
    // validating helper via exec(), not through execShell.
    exec: vi.fn(async (cmd: string, args: string[], opts?: { stdin?: string }) => {
      calls.push({ cmd: `${cmd} ${args.join(' ')}`, stdin: opts?.stdin });
      return { stdout: cmd === 'systemctl' ? 'active' : '', stderr: '', exitCode: 0 };
    }),
    execShell: vi.fn(async (cmd: string, opts?: { stdin?: string }) => {
      calls.push({ cmd, stdin: opts?.stdin });
      return { stdout: '', stderr: '', exitCode: 0 };
    }),
    writeFile: vi.fn(),
    readFile: vi.fn(),
    fileExists: vi.fn(),
  };
  return { executor, calls };
}

beforeEach(() => {
  const dataDir = mkdtempSync(join(tmpdir(), 'fd-portal-test-'));
  process.env.FD_PORTAL_DATA_DIR = dataDir;
  process.env.FD_UNIT_DIR = mkdtempSync(join(tmpdir(), 'fd-unit-test-'));
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('ok', { status: 200 })),
  );
});

function envPath(): string {
  return join(process.env.FD_PORTAL_DATA_DIR!, 'portal.env');
}

function unitPath(): string {
  return join(process.env.FD_UNIT_DIR!, 'fd-portal.service');
}

describe('enableCms', () => {
  it('creates portal.env (mode 600, three secrets) and installs the unit via the validating helper', async () => {
    const db = makeDb();
    seedLocalServer(db);
    const { executor, calls } = makeExecutor();

    await enableCms(db, executor);

    expect(existsSync(envPath())).toBe(true);
    expect(statSync(envPath()).mode & 0o777).toBe(0o600);

    const content = readFileSync(envPath(), 'utf8');
    expect(content).toContain('PORT=9100');
    expect(content).toMatch(/PORTAL_SESSION_SECRET=[0-9a-f]{64}/);
    expect(content).toMatch(/PORTAL_ENCRYPTION_KEY=[0-9a-f]{64}/);
    expect(content).toMatch(/PORTAL_ADMIN_TOKEN=[0-9a-f]{64}/);

    // `sudo tee <unit path>` was the worst grant in the sudoers whitelist: the
    // file name could be constrained by a glob, but the unit BODY arrived on
    // stdin unchecked, so User=root plus any ExecStart reached uid 0 (AUDIT C-3).
    // The install must go through fd-install-unit, which validates the body.
    const installCall = calls.find((c) => c.cmd.includes('fd-install-unit'));
    expect(installCall?.cmd).toBe('sudo /usr/local/lib/frostdeploy/fd-install-unit fd-portal');
    expect(installCall?.stdin).toContain('EnvironmentFile=/var/lib/frostdeploy-portal/portal.env');
    expect(installCall?.stdin).toContain('User=frostdeploy');
    expect(calls.some((c) => c.cmd.includes('tee'))).toBe(false);
  });

  it('does not rotate PORTAL_ENCRYPTION_KEY on a repeated call', async () => {
    const db = makeDb();
    seedLocalServer(db);
    const { executor } = makeExecutor();

    await enableCms(db, executor);
    const before = readFileSync(envPath(), 'utf8').match(/PORTAL_ENCRYPTION_KEY=(\S+)/)?.[1];
    expect(before).toBeTruthy();

    await enableCms(db, executor);
    const after = readFileSync(envPath(), 'utf8').match(/PORTAL_ENCRYPTION_KEY=(\S+)/)?.[1];
    expect(after).toBe(before);
  });

  it('appends a missing PORTAL_ADMIN_TOKEN to an existing env and syncs it to settings', async () => {
    const db = makeDb();
    seedLocalServer(db);
    writeFileSync(
      envPath(),
      [
        'PORT=9100',
        'NODE_ENV=production',
        'DATABASE_PATH=/var/lib/frostdeploy-portal/portal.db',
        'PORTAL_SESSION_SECRET=existing-secret',
        'PORTAL_ENCRYPTION_KEY=existing-key',
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    const { executor } = makeExecutor();

    await enableCms(db, executor);

    const content = readFileSync(envPath(), 'utf8');
    expect(content).toContain('PORTAL_ENCRYPTION_KEY=existing-key');
    const token = content.match(/PORTAL_ADMIN_TOKEN=([0-9a-f]{64})/)?.[1];
    expect(token).toBeTruthy();
    expect(getPortalAdminToken(db)).toBe(token);
  });
});

describe('disableCms', () => {
  it('stops and disables the unit, and does not delete portal.env', async () => {
    const db = makeDb();
    seedLocalServer(db);
    const { executor, calls } = makeExecutor();
    await enableCms(db, executor);
    expect(existsSync(envPath())).toBe(true);

    calls.length = 0;
    await disableCms(db, executor);

    expect(
      calls.some((c) => c.cmd === 'sudo /usr/local/lib/frostdeploy/fd-systemctl stop fd-portal'),
    ).toBe(true);
    expect(
      calls.some((c) => c.cmd === 'sudo /usr/local/lib/frostdeploy/fd-systemctl disable fd-portal'),
    ).toBe(true);
    expect(existsSync(envPath())).toBe(true);
  });
});

describe('getCmsStatus', () => {
  it('is disabled with no unit file, and reports the portal URL once installed with a domain', async () => {
    const db = makeDb();
    seedLocalServer(db);
    const { executor } = makeExecutor();

    const before = await getCmsStatus(db, executor);
    expect(before.enabled).toBe(false);
    expect(before.url).toBeNull();

    writeFileSync(unitPath(), 'stub unit');
    setSetting(db, 'platform_domain', 'example.com');

    const after = await getCmsStatus(db, executor);
    expect(after.enabled).toBe(true);
    expect(after.url).toBe('https://cms.example.com');
  });
});

describe('portalAdminFetch', () => {
  it('throws CMS_NOT_ENABLED when no admin token has been stored', async () => {
    const db = makeDb();
    seedLocalServer(db);
    await expect(portalAdminFetch(db, '/api/whatever')).rejects.toThrow('CMS_NOT_ENABLED');
  });

  it('throws CMS_UNAVAILABLE when the token exists but the portal is unreachable', async () => {
    const db = makeDb();
    seedLocalServer(db);
    setEncryptedSetting(db, 'portal_admin_token', 'tok-123');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    try {
      await expect(portalAdminFetch(db, '/admin/clients')).rejects.toThrow('CMS_UNAVAILABLE');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

/**
 * `siteUrl` — единственное место, где платформенный адрес проекта хранится
 * копией, а не выводится: портал живёт в отдельном сервисе со своей базой.
 * Смена домена платформы делала эту копию протухшей, и починить её можно было
 * только отзывом и повторной выдачей доступа — клиент получал новые пароль и
 * ключ из-за переезда, к которому не имел отношения.
 */
describe('syncPortalSiteUrls', () => {
  let db: DbClient;
  let calls: Array<{ url: string; method: string; body: unknown }>;

  const okJson = (data: unknown) =>
    new Response(JSON.stringify({ success: true, data }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  function stubFetch(impl: (url: string, init?: RequestInit) => Response) {
    return vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({
          url,
          method: init?.method ?? 'GET',
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return impl(url, init);
      });
  }

  function seedProject(id: string, name: string) {
    db.insert(projects)
      .values({
        id,
        name,
        serverId: 'local',
        repoUrl: 'https://github.com/x/y',
        kind: 'static',
        baseDir: `/srv/frostdeploy/${name}`,
        serviceName: `fd-${name}`,
        status: 'active',
      })
      .run();
  }

  function client(id: string, projectId: string, siteUrl: string) {
    return { id, email: `${id}@example.com`, frostdeployProjectId: projectId, siteUrl };
  }

  beforeEach(() => {
    db = makeDb();
    seedLocalServer(db);
    setSetting(db, 'platform_domain', 'creative-solution.ru');
    setEncryptedSetting(db, 'portal_admin_token', 'tok-123');
    calls = [];
  });

  it('переселяет клиента, чей siteUrl остался на прежнем домене', async () => {
    seedProject('p1', 'shop');
    const spy = stubFetch((url) =>
      url.endsWith('/admin/clients')
        ? okJson([client('c1', 'p1', 'https://shop.obrazz-ai.ru')])
        : okJson({ id: 'c1', siteUrl: 'https://shop.creative-solution.ru' }),
    );
    try {
      const result = await syncPortalSiteUrls(db);

      expect(result.updated).toBe(1);
      expect(result.failed).toEqual([]);
      expect(result.unavailable).toBeNull();
      const patch = calls.find((c) => c.method === 'PATCH')!;
      expect(patch.url).toContain('/admin/clients/c1/site-url');
      expect(patch.body).toEqual({ siteUrl: 'https://shop.creative-solution.ru' });
    } finally {
      spy.mockRestore();
    }
  });

  it('клиента с уже актуальным адресом не трогает', async () => {
    seedProject('p1', 'shop');
    const spy = stubFetch(() => okJson([client('c1', 'p1', 'https://shop.creative-solution.ru')]));
    try {
      const result = await syncPortalSiteUrls(db);

      expect(result.updated).toBe(0);
      expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('клиент, чьего проекта в панели уже нет, попадает в skipped', async () => {
    const spy = stubFetch(() => okJson([client('c1', 'gone', 'https://old.obrazz-ai.ru')]));
    try {
      const result = await syncPortalSiteUrls(db);

      expect(result.skipped).toBe(1);
      expect(result.updated).toBe(0);
      expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('выключенный портал не роняет синхронизацию, а объясняется', async () => {
    seedProject('p1', 'shop');
    const spy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    try {
      const result = await syncPortalSiteUrls(db);

      expect(result.unavailable).toBe('CMS_UNAVAILABLE');
      expect(result.updated).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('ошибка на одном клиенте не мешает остальным', async () => {
    seedProject('p1', 'shop');
    seedProject('p2', 'blog');
    const spy = stubFetch((url) => {
      if (url.endsWith('/admin/clients')) {
        return okJson([
          client('c1', 'p1', 'https://shop.obrazz-ai.ru'),
          client('c2', 'p2', 'https://blog.obrazz-ai.ru'),
        ]);
      }
      return url.includes('/c1/')
        ? new Response('boom', { status: 500 })
        : okJson({ id: 'c2', siteUrl: 'https://blog.creative-solution.ru' });
    });
    try {
      const result = await syncPortalSiteUrls(db);

      expect(result.updated).toBe(1);
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]!.id).toBe('c1');
    } finally {
      spy.mockRestore();
    }
  });
});

/**
 * §5.3: `content_root` панель отдавала порталу один раз, на выдаче доступа, и
 * он застывал навсегда. Смена rootDir web-сервиса ломала клиента МОЛЧА — все
 * пути GitHub уходили мимо, — а починкой был только отзыв и повторная выдача
 * доступа: новый пароль и новый ключ из-за переезда каталога.
 */
describe('syncPortalContentRoots', () => {
  let db: DbClient;
  let calls: Array<{ url: string; method: string; body: unknown }>;

  const okJson = (data: unknown) =>
    new Response(JSON.stringify({ success: true, data }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  function stubFetch(impl: (url: string, init?: RequestInit) => Response) {
    return vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({
          url,
          method: init?.method ?? 'GET',
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return impl(url, init);
      });
  }

  function seedProject(id: string, name: string, rootDir: string | null = null) {
    db.insert(projects)
      .values({
        id,
        name,
        serverId: 'local',
        repoUrl: 'https://github.com/x/y',
        kind: 'static',
        rootDir,
        baseDir: `/srv/frostdeploy/${name}`,
        serviceName: `fd-${name}`,
        status: 'active',
      })
      .run();
  }

  function seedService(
    projectId: string,
    name: string,
    opts: {
      rootDir: string | null;
      role?: 'web' | 'worker';
      runtime?: 'static' | 'node';
      sortOrder: number;
    },
  ) {
    db.insert(services)
      .values({
        id: `${projectId}-${name}`,
        projectId,
        serverId: 'local',
        name,
        runtime: opts.runtime ?? 'static',
        role: opts.role ?? 'web',
        rootDir: opts.rootDir,
        serviceName: `fd-${projectId}-${name}`,
        sortOrder: opts.sortOrder,
      })
      .run();
  }

  function client(id: string, projectId: string, contentRoot: string | null) {
    return {
      id,
      email: `${id}@example.com`,
      frostdeployProjectId: projectId,
      siteUrl: 'https://shop.creative-solution.ru',
      contentRoot,
    };
  }

  beforeEach(() => {
    db = makeDb();
    seedLocalServer(db);
    setSetting(db, 'platform_domain', 'creative-solution.ru');
    setEncryptedSetting(db, 'portal_admin_token', 'tok-123');
    calls = [];
  });

  it('чинит клиента, чей подкаталог отстал от rootDir web-сервиса', async () => {
    seedProject('p1', 'shop');
    seedService('p1', 'app', { rootDir: 'apps/site', sortOrder: 0 });
    const spy = stubFetch((url) =>
      url.endsWith('/admin/clients')
        ? okJson([client('c1', 'p1', 'website')])
        : okJson({ id: 'c1', contentRoot: 'apps/site' }),
    );
    try {
      const result = await syncPortalContentRoots(db);

      expect(result.updated).toBe(1);
      expect(result.failed).toEqual([]);
      const patch = calls.find((c) => c.method === 'PATCH')!;
      expect(patch.url).toContain('/admin/clients/c1/content-root');
      expect(patch.body).toEqual({ contentRoot: 'apps/site' });
    } finally {
      spy.mockRestore();
    }
  });

  it('клиента с верным подкаталогом не трогает', async () => {
    seedProject('p1', 'shop');
    seedService('p1', 'app', { rootDir: 'website', sortOrder: 0 });
    const spy = stubFetch(() => okJson([client('c1', 'p1', 'website')]));
    try {
      const result = await syncPortalContentRoots(db);

      expect(result.updated).toBe(0);
      expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('сайт, переехавший в корень репо, получает null — а не остаётся в старом каталоге', async () => {
    seedProject('p1', 'shop');
    seedService('p1', 'app', { rootDir: null, sortOrder: 0 });
    const spy = stubFetch((url) =>
      url.endsWith('/admin/clients')
        ? okJson([client('c1', 'p1', 'website')])
        : okJson({ id: 'c1', contentRoot: null }),
    );
    try {
      const result = await syncPortalContentRoots(db);

      expect(result.updated).toBe(1);
      expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ contentRoot: null });
    } finally {
      spy.mockRestore();
    }
  });

  it('клиент, чьего проекта в панели уже нет, попадает в skipped', async () => {
    const spy = stubFetch(() => okJson([client('c1', 'gone', 'website')]));
    try {
      const result = await syncPortalContentRoots(db);

      expect(result.skipped).toBe(1);
      expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('выключенный портал не роняет синхронизацию, а объясняется', async () => {
    seedProject('p1', 'shop');
    const spy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    try {
      const result = await syncPortalContentRoots(db);

      expect(result.unavailable).toBe('CMS_UNAVAILABLE');
      expect(result.updated).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  /**
   * Выборка обязана совпадать с выдачей доступа (projects.ts grant-access):
   * primary среди web/static, воркеры мимо, фолбэк на project.rootDir.
   * Разойдутся — синхронизация «починит» клиента на путь, которого выдача
   * доступа никогда бы ему не дала.
   */
  describe('resolveProjectContentRoot', () => {
    it('берёт primary web-сервис, а не первую попавшуюся строку', () => {
      seedProject('p1', 'shop', 'legacy-root');
      seedService('p1', 'worker', {
        rootDir: 'jobs',
        role: 'worker',
        runtime: 'node',
        sortOrder: 0,
      });
      seedService('p1', 'web', { rootDir: 'website', sortOrder: 1 });
      expect(resolveProjectContentRoot(db, 'p1')).toBe('website');
    });

    it('без services-строк падает на project.rootDir (legacy-проект)', () => {
      seedProject('p1', 'shop', 'website');
      expect(resolveProjectContentRoot(db, 'p1')).toBe('website');
    });

    it('неизвестный проект — undefined, а не null: правильного значения нет', () => {
      expect(resolveProjectContentRoot(db, 'nope')).toBeUndefined();
    });
  });
});

// M1 (final review): the "KEEP IN SYNC" comment above UNIT_CONTENT is only a
// promise until something checks it. Without this, `enableCms` could install
// a unit that silently diverges from what the installer ships in the release
// tarball, splitting panel-managed and installer-managed hosts onto
// different unit definitions with nothing surfacing the drift.
describe('UNIT_CONTENT drift guard', () => {
  it('is byte-identical to scripts/dist/fd-portal.service', () => {
    const shipped = readFileSync(
      resolve(import.meta.dirname, '../../../../scripts/dist/fd-portal.service'),
      'utf8',
    );
    expect(UNIT_CONTENT).toBe(shipped);
  });
});
