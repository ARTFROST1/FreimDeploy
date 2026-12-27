/**
 * Finding I-4: the wizard never sent `rootDir` to /detect, so the server's
 * "explicit user rootDir beats frostdeploy.json's rootDir" precedence was
 * unreachable and setting Root directory per the honest "nothing found" hint
 * never re-scoped detection. `detectFramework`'s `root_dir` wiring is the
 * fix's client-side half: this pins the exact request body shape, in
 * particular that an empty/whitespace-only rootDir is OMITTED rather than
 * sent as `''` — the server's zod schema (`root_dir: safeRelPathSchema.optional()`)
 * and detector-service.ts's `userRootDir ? 'user' : ...` both treat "key
 * absent" as "the user hasn't typed one"; sending `''` would not mean that.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { detectFramework } from '../projects';

// jsdom isn't in this project — the client only needs `window.location` (see
// client-401.test.ts for the same pattern), so that's all we stub.
beforeEach(() => {
  (globalThis as { window?: unknown }).window = {
    location: { pathname: '/projects/new', href: 'http://localhost/projects/new' },
  };
});

function stubFetch(): { calls: Array<{ url: string; body: unknown }> } {
  const calls: Array<{ url: string; body: unknown }> = [];
  globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return {
      status: 200,
      json: async () => ({ success: true, data: {} }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { calls };
}

describe('detectFramework — root_dir request body', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('includes root_dir when a non-empty rootDir is given', async () => {
    const { calls } = stubFetch();
    await detectFramework('https://github.com/acme/repo', 'main', 'apps/web');
    expect(calls[0]?.body).toEqual({
      repo_url: 'https://github.com/acme/repo',
      branch: 'main',
      root_dir: 'apps/web',
    });
  });

  it('trims rootDir before sending', async () => {
    const { calls } = stubFetch();
    await detectFramework('https://github.com/acme/repo', 'main', '  apps/web  ');
    expect((calls[0]?.body as { root_dir?: string }).root_dir).toBe('apps/web');
  });

  it('omits root_dir entirely (not "") when rootDir is empty', async () => {
    const { calls } = stubFetch();
    await detectFramework('https://github.com/acme/repo', 'main', '');
    const body = calls[0]?.body as Record<string, unknown>;
    expect('root_dir' in body).toBe(false);
  });

  it('omits root_dir entirely when rootDir is whitespace-only', async () => {
    const { calls } = stubFetch();
    await detectFramework('https://github.com/acme/repo', 'main', '   ');
    const body = calls[0]?.body as Record<string, unknown>;
    expect('root_dir' in body).toBe(false);
  });

  it('omits root_dir entirely when rootDir is not given at all', async () => {
    const { calls } = stubFetch();
    await detectFramework('https://github.com/acme/repo', 'main');
    const body = calls[0]?.body as Record<string, unknown>;
    expect('root_dir' in body).toBe(false);
  });
});
