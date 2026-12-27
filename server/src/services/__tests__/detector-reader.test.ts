import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  detectFramework,
  detectProjectServices,
  githubRepoReader,
  scopedReader,
  classifyDetectError,
} from '../detector-service.js';
import type { RepoEntry, RepoReader } from '../detector-service.js';
import { GithubApiError } from '../git-service.js';

// Regression guard for the blobless rewrite: detector-service.ts used to
// `git clone --depth 1` the whole repo into tmpdir just to read a handful of
// manifest files, which blew the 30s timeout on a large repo. It now reads
// exactly the files/listings it needs over the GitHub Contents API. These
// tests pin the exact request shape so a future change can't quietly
// reintroduce a full clone/download without a test noticing.

const CONTENTS_BASE = 'https://api.github.com/repos/acme/widgets/contents';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('detectFramework — request shape over the GitHub Contents API', () => {
  it('a full run against an Astro static repo requests only known-needed paths', async () => {
    const files: Record<string, string> = {
      // Root listing — fetched first, by ensureRootExists (finding I-1: this
      // is what lets detectFramework tell "repo/branch doesn't exist" apart
      // from "this one file happens to be absent").
      [CONTENTS_BASE]: JSON.stringify([
        { name: 'package.json', type: 'file' },
        { name: 'astro.config.mjs', type: 'file' },
      ]),
      [`${CONTENTS_BASE}/package.json`]: JSON.stringify({
        name: 'website',
        dependencies: { astro: '^4.0.0' },
      }),
      [`${CONTENTS_BASE}/astro.config.mjs`]: `export default defineConfig({ output: 'static' });`,
      // astro.config.ts / astro.config.js deliberately absent (404) — resolveAstro
      // checks all three candidate config filenames.
    };

    const fetchMock = vi.fn(async (url: string | URL) => {
      const key = url.toString();
      if (key in files) return new Response(files[key], { status: 200 });
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await detectFramework('https://github.com/acme/widgets');
    expect(result.framework).toBe('astro-static');

    // No unrelated file, and definitely no attempt to enumerate/download the
    // whole tree — the root listing (ensureRootExists), frostdeploy.json
    // (Task 2 of the blobless/config-aware detector work — absent here, a
    // 404) plus the manifest plus the three candidate Astro config
    // filenames, in the order detection checks them.
    const requestedUrls = fetchMock.mock.calls.map(([url]) => url.toString());
    expect(requestedUrls).toEqual([
      CONTENTS_BASE,
      `${CONTENTS_BASE}/frostdeploy.json`,
      `${CONTENTS_BASE}/package.json`,
      `${CONTENTS_BASE}/astro.config.mjs`,
      `${CONTENTS_BASE}/astro.config.ts`,
      `${CONTENTS_BASE}/astro.config.js`,
    ]);
  });
});

// Finding I-1: before this, EVERY 404 (including "repo doesn't exist" and "no
// commit for this ref/branch") was mapped to null/[] by read()/list(), so a
// bad repo URL or a typo'd branch produced `nothingDetected: true` — the
// wizard then showed the "мы ничего не нашли, проверьте Root directory" hint
// for what was actually a completely wrong cause. `ensureRootExists` (called
// once, up front, against the unscoped reader) is the one place that 404 is
// NOT swallowed, so it now surfaces as a real `GithubApiError(404)` that
// `classifyDetectError` turns into `DETECT_NOT_FOUND` — the honest reason.
describe('ensureRootExists reachability — DETECT_NOT_FOUND (finding I-1)', () => {
  it('detectFramework rejects with GithubApiError(404) when the repo root itself 404s', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Not Found', { status: 404, statusText: 'Not Found' })),
    );

    await expect(detectFramework('https://github.com/acme/ghost-repo')).rejects.toMatchObject({
      name: 'GithubApiError',
      status: 404,
    });
  });

  it('detectProjectServices rejects with GithubApiError(404) when the repo root itself 404s', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Not Found', { status: 404, statusText: 'Not Found' })),
    );

    await expect(detectProjectServices('https://github.com/acme/ghost-repo')).rejects.toMatchObject(
      { name: 'GithubApiError', status: 404 },
    );
  });

  it('classifyDetectError turns that GithubApiError(404) into DETECT_NOT_FOUND', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Not Found', { status: 404, statusText: 'Not Found' })),
    );

    await detectFramework('https://github.com/acme/ghost-repo').catch((err) => {
      expect(classifyDetectError(err).code).toBe('DETECT_NOT_FOUND');
    });
  });

  it('a repo that exists but has neither frostdeploy.json nor package.json still detects normally (root 200, individual files 404)', async () => {
    const base = 'https://api.github.com/repos/acme/bare/contents';
    const fetchMock = vi.fn(async (url: string | URL) => {
      const key = url.toString();
      // Root listing exists (empty repo) — everything else 404s, which must
      // stay "file absent", not "repo absent".
      if (key === base) return new Response(JSON.stringify([]), { status: 200 });
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await detectFramework('https://github.com/acme/bare');
    expect(result.framework).toBe('static');
    expect(result.nothingDetected).toBe(true);
  });

  it('a rootDir the user typed that does not exist under an otherwise-real repo is still just "nothing there" — never DETECT_NOT_FOUND', async () => {
    // The repo root itself exists (200); only the user-typed rootDir
    // subfolder is absent. ensureRootExists runs against the UNSCOPED
    // reader, so this must succeed and fall through to a normal
    // "nothing detected" result, not a 404 classification.
    const base = 'https://api.github.com/repos/acme/real-repo/contents';
    const fetchMock = vi.fn(async (url: string | URL) => {
      const key = url.toString();
      if (key === base)
        return new Response(JSON.stringify([{ name: 'src', type: 'dir' }]), {
          status: 200,
        });
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await detectFramework(
      'https://github.com/acme/real-repo',
      undefined,
      undefined,
      'does-not-exist',
    );
    expect(result.nothingDetected).toBe(true);
  });
});

describe('detectProjectServices — request shape over the GitHub Contents API (multi-candidate)', () => {
  it('a repo with 2 service candidate dirs requests only known-needed paths — no full-tree enumeration', async () => {
    const base = 'https://api.github.com/repos/acme/multisvc/contents';
    // Root listing is requested as exactly `base` (no trailing slash — see
    // contentsUrl: encodedPath === '' skips the '/${encodedPath}' suffix).
    const files: Record<string, string> = {
      [base]: JSON.stringify([
        { name: 'telegram-bot', type: 'dir' },
        { name: 'website', type: 'dir' },
      ]),
      [`${base}/website`]: JSON.stringify([
        { name: 'package.json', type: 'file' },
        { name: 'astro.config.mjs', type: 'file' },
      ]),
      [`${base}/telegram-bot`]: JSON.stringify([
        { name: 'requirements.txt', type: 'file' },
        { name: 'bot.py', type: 'file' },
      ]),
      [`${base}/website/package.json`]: JSON.stringify({
        name: 'website',
        dependencies: { astro: '^4.0.0' },
      }),
      [`${base}/website/astro.config.mjs`]: `export default defineConfig({ output: 'static' });`,
      [`${base}/telegram-bot/requirements.txt`]: 'aiogram==3.4.1\n',
    };

    const fetchMock = vi.fn(async (url: string | URL) => {
      const key = url.toString();
      if (key in files) return new Response(files[key], { status: 200 });
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await detectProjectServices('https://github.com/acme/multisvc');

    // Sanity: the two candidates were actually detected correctly, not just
    // that some request list happened to match.
    expect(result.map((s) => s.name).sort()).toEqual(['telegram-bot', 'website']);
    const website = result.find((s) => s.name === 'website');
    expect(website).toMatchObject({ runtime: 'static', framework: 'astro-static', role: 'web' });
    const bot = result.find((s) => s.name === 'telegram-bot');
    expect(bot).toMatchObject({ runtime: 'python', role: 'worker' });

    // The known-needed requests: frostdeploy.json (absent), the root
    // listing, each candidate dir's listing (used to both decide "does this
    // dir have a manifest" and to check for entrypoint files like bot.py —
    // cached per dir, so re-checked fields don't cost extra requests), each
    // candidate's manifest/dependency file, and Astro's three candidate
    // config filenames for the website candidate. Sorted because the two
    // candidates are detected concurrently (Promise.all) and their request
    // interleaving is an implementation detail — the regression guard is
    // "exactly this set of paths, no full-tree enumeration", not a specific
    // interleave order.
    const requestedUrls = fetchMock.mock.calls.map(([url]) => url.toString()).sort();
    expect(requestedUrls).toEqual(
      [
        `${base}/frostdeploy.json`,
        base,
        `${base}/website`,
        `${base}/telegram-bot`,
        `${base}/website/package.json`,
        `${base}/website/astro.config.mjs`,
        `${base}/website/astro.config.ts`,
        `${base}/website/astro.config.js`,
        `${base}/telegram-bot/requirements.txt`,
        `${base}/telegram-bot/pyproject.toml`,
      ].sort(),
    );
  });
});

describe('scopedReader — rootDir prefixing', () => {
  function fakeReader(): { reader: RepoReader; calls: string[] } {
    const calls: string[] = [];
    const reader: RepoReader = {
      async exists(path: string) {
        calls.push(`exists:${path}`);
        return true;
      },
      async read(path: string) {
        calls.push(`read:${path}`);
        return `content of ${path}`;
      },
      async list(dirPath: string) {
        calls.push(`list:${dirPath}`);
        return [{ name: 'x', type: 'file' }] satisfies RepoEntry[];
      },
    };
    return { reader, calls };
  }

  it('prefixes exists/read/list with rootDir', async () => {
    const { reader, calls } = fakeReader();
    const scoped = scopedReader(reader, 'website');

    await expect(scoped.exists('package.json')).resolves.toBe(true);
    await expect(scoped.read('astro.config.mjs')).resolves.toBe(
      'content of website/astro.config.mjs',
    );
    await expect(scoped.list('src')).resolves.toEqual([{ name: 'x', type: 'file' }]);

    expect(calls).toEqual([
      'exists:website/package.json',
      'read:website/astro.config.mjs',
      'list:website/src',
    ]);
  });

  it("maps the '' path to rootDir itself, not rootDir/", async () => {
    const { reader, calls } = fakeReader();
    const scoped = scopedReader(reader, 'website');

    await scoped.exists('');
    await scoped.read('');
    await scoped.list('');

    expect(calls).toEqual(['exists:website', 'read:website', 'list:website']);
  });

  it('strips leading/trailing slashes from rootDir itself', async () => {
    const { reader, calls } = fakeReader();
    const scoped = scopedReader(reader, '/website/');

    await scoped.read('package.json');

    expect(calls).toEqual(['read:website/package.json']);
  });

  it('is a no-op passthrough for a falsy rootDir (null, undefined, "")', async () => {
    const { reader, calls } = fakeReader();

    await scopedReader(reader, null).read('package.json');
    await scopedReader(reader, undefined).read('package.json');
    await scopedReader(reader, '').read('package.json');

    expect(calls).toEqual(['read:package.json', 'read:package.json', 'read:package.json']);
  });
});

describe('githubRepoReader', () => {
  it('read() of a missing file returns null on a 404, not a thrown error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Not Found', { status: 404, statusText: 'Not Found' })),
    );

    const reader = githubRepoReader('https://github.com/acme/widgets');
    await expect(reader.read('nope.txt')).resolves.toBeNull();
  });

  it('exists() resolves from the cached directory listing — zero extra requests', async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const key = url.toString();
      if (key === CONTENTS_BASE) {
        return new Response(
          JSON.stringify([
            { name: 'package.json', type: 'file' },
            { name: 'src', type: 'dir' },
          ]),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${key}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const reader = githubRepoReader('https://github.com/acme/widgets');
    expect(await reader.exists('package.json')).toBe(true);
    expect(await reader.exists('missing.txt')).toBe(false);
    expect(await reader.exists('src')).toBe(true);

    // All three exists() checks resolve against the same root listing —
    // cached after the first fetch, so three checks cost exactly one request.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('list() of a missing directory returns [] rather than throwing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Not Found', { status: 404, statusText: 'Not Found' })),
    );

    const reader = githubRepoReader('https://github.com/acme/widgets');
    await expect(reader.list('no-such-dir')).resolves.toEqual([]);
  });

  it('sends the PAT as a Bearer header, never embedded in the URL', async () => {
    const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) => {
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const reader = githubRepoReader('https://github.com/acme/widgets', undefined, 'ghp_secret123');
    await reader.read('package.json');

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url.toString()).not.toContain('ghp_secret123');
    expect((init?.headers as Record<string, string>)['Authorization']).toBe('Bearer ghp_secret123');
  });

  it('throws GithubApiError carrying the status on a 401 (dead token)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response('Bad credentials', { status: 401, statusText: 'Unauthorized' }),
      ),
    );

    const reader = githubRepoReader('https://github.com/acme/widgets', undefined, 'ghp_dead');
    try {
      await reader.read('package.json');
      expect.unreachable('expected read() to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(GithubApiError);
      expect((err as GithubApiError).status).toBe(401);
    }
  });

  it('throws GithubApiError carrying the status on a 403 (rate limit / no access) for a listing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('rate limited', { status: 403, statusText: 'Forbidden' })),
    );

    const reader = githubRepoReader('https://github.com/acme/widgets');
    await expect(reader.list('')).rejects.toBeInstanceOf(GithubApiError);
  });
});
