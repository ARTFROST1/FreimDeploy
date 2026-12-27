import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  deriveUnixUser,
  validateUnixUser,
  ensureProjectUser,
  applyProjectOwnership,
  removeProjectUser,
  isDeveloperMachine,
  perSiteUserEligible,
} from '../unix-user.js';
import type { Executor } from '../../lib/executor/index.js';

function recorder() {
  const calls: string[] = [];
  const exec: Executor = {
    target: 'deploy@owner',
    exec: vi.fn(async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args].join(' '));
      return { stdout: '', stderr: '', exitCode: 0 };
    }),
    execShell: vi.fn(async (script: string) => {
      calls.push(script);
      return { stdout: '', stderr: '', exitCode: 0 };
    }),
    writeFile: vi.fn(),
    readFile: vi.fn(),
    fileExists: vi.fn(),
  };
  return { exec, calls };
}

describe('deriveUnixUser', () => {
  it('prefixes fd- and slugifies', () => {
    expect(deriveUnixUser('my-site')).toBe('fd-my-site');
    expect(deriveUnixUser('My_Site.RU')).toBe('fd-my-site-ru');
  });
  it('caps at 32 chars and trims trailing hyphens', () => {
    const u = deriveUnixUser('a'.repeat(60));
    expect(u.length).toBeLessThanOrEqual(32);
    expect(u.endsWith('-')).toBe(false);
    expect(validateUnixUser(u)).toBeUndefined();
  });
});

describe('validateUnixUser', () => {
  it.each(['fd-site', 'fd_x', 'app1'])('accepts %s', (u) => {
    expect(() => validateUnixUser(u)).not.toThrow();
  });
  it.each(['1abc', 'Bad', 'a b', 'x;y', 'a'.repeat(33)])('rejects %s', (u) => {
    expect(() => validateUnixUser(u)).toThrow(/Invalid unix username/);
  });
});

// User/ownership operations go through the root-owned validating helper
// fd-create-user instead of raw sudo useradd/chgrp/chmod/userdel. The old
// sudoers globs were both desynced from this code (whitelist said `fd-app-*`,
// code creates `fd-<name>`, so nothing worked) and unsound (`fnmatch` without
// FNM_PATHNAME lets `*` span `/`, and a trailing `*` swallows extra args). See
// AUDIT C-3 and scripts/fd-create-user.
const HELPER = '/usr/local/lib/frostdeploy/fd-create-user';

describe('ensureProjectUser', () => {
  it('delegates to the validating helper, which is itself idempotent', async () => {
    const { exec, calls } = recorder();
    await ensureProjectUser(exec, 'fd-site');
    expect(calls[0]).toBe(`sudo ${HELPER} fd-site`);
  });
  it('rejects an unsafe username before running anything', async () => {
    const { exec, calls } = recorder();
    await expect(ensureProjectUser(exec, 'bad; rm -rf /')).rejects.toThrow(/Invalid/);
    expect(calls).toHaveLength(0);
  });
});

describe('applyProjectOwnership', () => {
  it('grants group read on the tree and group write on shared', async () => {
    const { exec, calls } = recorder();
    await applyProjectOwnership(
      exec,
      'fd-site',
      '/srv/frostdeploy/site',
      '/srv/frostdeploy/site/shared',
    );
    // One helper call replaces chgrp+chmod+chmod; the helper canonicalises both
    // paths and refuses anything outside an allowed project root.
    expect(calls[0]).toBe(
      `sudo ${HELPER} --grant fd-site /srv/frostdeploy/site /srv/frostdeploy/site/shared`,
    );
  });

  it('rejects an unsafe username before running anything', async () => {
    const { exec, calls } = recorder();
    await expect(
      applyProjectOwnership(
        exec,
        'bad; rm -rf /',
        '/srv/frostdeploy/x',
        '/srv/frostdeploy/x/shared',
      ),
    ).rejects.toThrow(/Invalid/);
    expect(calls).toHaveLength(0);
  });
});

describe('removeProjectUser', () => {
  it('userdels best-effort', async () => {
    const { exec, calls } = recorder();
    await removeProjectUser(exec, 'fd-site');
    expect(calls[0]).toBe(`sudo ${HELPER} --remove fd-site`);
  });
});

/**
 * QA F-22 (2026-08-29): «локальный сервер» ≠ «машина разработчика».
 *
 * Раньше персональный юзер не выдавался при `servers.is_local = 1`, а это
 * дефолтная установка продукта (панель и сайты на одном VDS), а не dev-машина —
 * и сайт поднимался с `User=frostdeploy`, то есть от учётной записи панели, из
 * которой читаются ключ шифрования и база панели.
 */
describe('isDeveloperMachine / perSiteUserEligible (F-22)', () => {
  const saved = { node: process.env.NODE_ENV, cors: process.env.FD_DEV_CORS };

  afterEach(() => {
    if (saved.node === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved.node;
    if (saved.cors === undefined) delete process.env.FD_DEV_CORS;
    else process.env.FD_DEV_CORS = saved.cors;
  });

  it('is not a developer machine without the explicit opt-in', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.FD_DEV_CORS;
    // Одного `NODE_ENV !== 'production'` мало: он fail-open (установка со
    // старым .env, запуск руками) и молча снял бы изоляцию со всех сайтов.
    expect(isDeveloperMachine()).toBe(false);
  });

  it('is a developer machine with FD_DEV_CORS=1 outside production', () => {
    process.env.NODE_ENV = 'development';
    process.env.FD_DEV_CORS = '1';
    expect(isDeveloperMachine()).toBe(true);
  });

  it('is never a developer machine when NODE_ENV=production', () => {
    process.env.NODE_ENV = 'production';
    process.env.FD_DEV_CORS = '1';
    expect(isDeveloperMachine()).toBe(false);
  });

  it('grants a per-site user to a process runtime on an owner server', () => {
    process.env.NODE_ENV = 'production';
    expect(perSiteUserEligible({ hasProcessRuntime: true, serverProfile: 'owner' })).toBe(true);
  });

  it('never grants one to static (no process to isolate)', () => {
    process.env.NODE_ENV = 'production';
    expect(perSiteUserEligible({ hasProcessRuntime: false, serverProfile: 'owner' })).toBe(false);
  });

  it('never grants one on a guest server (no system operations there at all)', () => {
    process.env.NODE_ENV = 'production';
    expect(perSiteUserEligible({ hasProcessRuntime: true, serverProfile: 'guest' })).toBe(false);
  });

  it('skips provisioning on a developer machine', () => {
    process.env.NODE_ENV = 'development';
    process.env.FD_DEV_CORS = '1';
    expect(perSiteUserEligible({ hasProcessRuntime: true, serverProfile: 'owner' })).toBe(false);
  });
});
