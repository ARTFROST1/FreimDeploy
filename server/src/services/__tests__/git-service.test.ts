import { describe, it, expect, afterEach, vi } from 'vitest';
import { getCommits, validateGithubToken, GitHubAuthError } from '../git-service.js';

// Regression: an expired/revoked PAT made getCommits throw a plain Error, which
// the commits route had no way to tell apart from any other GitHub failure —
// it 500'd with no hint that the fix is "update your token" (see
// server/src/routes/projects.ts GET /:id/commits).
describe('getCommits — auth failures', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('throws GitHubAuthError (not a plain Error) on a 401', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response('bad credentials', { status: 401, statusText: 'Unauthorized' }),
      ),
    );

    await expect(
      getCommits('https://github.com/acme/widgets', 'main', 'ghp_dead'),
    ).rejects.toBeInstanceOf(GitHubAuthError);
  });

  it('carries the status on the thrown GitHubAuthError for a 403', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('forbidden', { status: 403, statusText: 'Forbidden' })),
    );

    try {
      await getCommits('https://github.com/acme/widgets', 'main', 'ghp_dead');
      expect.unreachable('expected getCommits to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(GitHubAuthError);
      expect((err as GitHubAuthError).status).toBe(403);
    }
  });

  it('treats a 403 with x-ratelimit-remaining:0 as rate-limit, NOT an auth error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('rate limited', {
            status: 403,
            statusText: 'Forbidden',
            headers: { 'x-ratelimit-remaining': '0' },
          }),
      ),
    );

    // A fine token that merely hit the rate limit must not be reported as invalid.
    await expect(
      getCommits('https://github.com/acme/widgets', 'main', 'ghp_fine'),
    ).rejects.not.toBeInstanceOf(GitHubAuthError);
  });

  it('still throws a plain (non-auth) Error for other non-ok statuses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('boom', { status: 503, statusText: 'Service Unavailable' })),
    );

    await expect(getCommits('https://github.com/acme/widgets', 'main')).rejects.not.toBeInstanceOf(
      GitHubAuthError,
    );
  });
});

describe('validateGithubToken', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports valid:true and the expiry header for a live token', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({}), {
            status: 200,
            headers: {
              'github-authentication-token-expiration': '2026-10-27 12:00:00 UTC',
              'x-oauth-scopes': 'repo',
            },
          }),
      ),
    );

    const result = await validateGithubToken('ghp_live');
    expect(result).toEqual({
      valid: true,
      status: 200,
      expiresAt: '2026-10-27 12:00:00 UTC',
      scopes: 'repo',
    });
  });

  it('reports valid:false for a 401', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response('bad credentials', { status: 401, statusText: 'Unauthorized' }),
      ),
    );

    const result = await validateGithubToken('ghp_dead');
    expect(result.valid).toBe(false);
    expect(result.status).toBe(401);
    expect(result.expiresAt).toBeNull();
  });

  it('calls the cheap rate_limit endpoint, not a real API call', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await validateGithubToken('ghp_x');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/rate_limit',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer ghp_x' }),
      }),
    );
  });
});

// CMS-F31. Кэш getCommits (60 с) стоял на пути у того, кто решает, ЧТО
// деплоить. Две правки контента подряд из CMS-портала укладываются в это окно
// без труда: второй resolveLatestCommit получал предыдущий HEAD, очередь
// схлопывала оба деплоя в пересборку одного SHA, панель рапортовала «успех»,
// а сайт оставался позади репозитория — и следующего триггера уже не было.
// Воспроизведено на стенде 2026-08-31: репозиторий на 106f3c10, живой сайт на
// 79490ec8, удалённый товар остался открываться.
describe('getCommits — кэш и его обход (CMS-F31)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const commitsBody = (sha: string) =>
    JSON.stringify([
      { sha, commit: { message: 'c', author: { name: 'a', date: '2026-08-31T00:00:00Z' } } },
    ]);

  it('обход кэша видит новый HEAD там, где кэш вернул бы старый', async () => {
    // Уникальный репозиторий на каждый прогон: кэш в модуле живёт между тестами.
    const repo = `https://github.com/acme/cms-f31-${Date.now()}`;
    let head = 'aaaaaaa';
    const fetchMock = vi.fn(
      async () => new Response(commitsBody(head), { status: 200, headers: { etag: `"${head}"` } }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const first = await getCommits(repo, 'main', 'ghp_ok');
    expect(first[0]!.sha).toBe('aaaaaaa');

    head = 'bbbbbbb'; // прилетел новый коммит — как вторая правка из портала

    // Так ходит список коммитов в панели: кэш ещё горячий, отдаёт старое.
    const cached = await getCommits(repo, 'main', 'ghp_ok');
    expect(cached[0]!.sha).toBe('aaaaaaa');

    // Так обязан ходить resolveLatestCommit.
    const fresh = await getCommits(repo, 'main', 'ghp_ok', { skipCache: true });
    expect(fresh[0]!.sha).toBe('bbbbbbb');
  });

  it('обход кэша не тратит лимит впустую: etag уходит в If-None-Match', async () => {
    const repo = `https://github.com/acme/cms-f31-etag-${Date.now()}`;
    const seen: Array<Record<string, string>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        seen.push((init?.headers ?? {}) as Record<string, string>);
        return new Response(commitsBody('aaaaaaa'), { status: 200, headers: { etag: '"tag-1"' } });
      }),
    );

    await getCommits(repo, 'main', 'ghp_ok');
    await getCommits(repo, 'main', 'ghp_ok', { skipCache: true });

    expect(seen[1]!['If-None-Match']).toBe('"tag-1"');
  });

  it('304 на обходе кэша отдаёт сохранённые данные, а не пустоту', async () => {
    const repo = `https://github.com/acme/cms-f31-304-${Date.now()}`;
    let first = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (first) {
          first = false;
          return new Response(commitsBody('aaaaaaa'), {
            status: 200,
            headers: { etag: '"tag-1"' },
          });
        }
        return new Response(null, { status: 304 });
      }),
    );

    await getCommits(repo, 'main', 'ghp_ok');
    const fresh = await getCommits(repo, 'main', 'ghp_ok', { skipCache: true });
    expect(fresh[0]!.sha).toBe('aaaaaaa');
  });
});
