/**
 * `triggerDeploy(projectId, opts?)` — env-redeploy Task 4 changed the
 * signature from a bare `sha?` positional arg to `{sha?, force?}`. This
 * pins the request body for the three shapes callers actually use:
 * no opts ("Задеплоить последний"), `{sha}` (rollback-list redeploy /
 * new-project's first deploy), and `{sha, force}` ("Пересобрать" — see
 * `ui/src/hooks/use-rebuild-deploy.ts`). A regression here (e.g. `force`
 * silently dropped, or `sha` sent as `undefined` instead of omitted) would
 * make the rebuild button either a no-op or deploy the wrong commit without
 * any test failing elsewhere, since the pipeline only sees the HTTP body.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { triggerDeploy } from '../deploys';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

function mockFetch() {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: { get: (name: string) => (name === 'X-Deployment-Id' ? 'dep-1' : null) },
    json: async () => ({}),
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

function bodyOf(fetchMock: ReturnType<typeof mockFetch>): unknown {
  const call = fetchMock.mock.calls[0] as [string, RequestInit];
  return JSON.parse(call[1].body as string);
}

describe('triggerDeploy — request body per opts shape', () => {
  it('no opts → {} (server resolves the latest commit)', async () => {
    const fetchMock = mockFetch();
    await triggerDeploy('proj-1');
    expect(bodyOf(fetchMock)).toEqual({});
  });

  it('{sha} → {sha}, no force key at all', async () => {
    const fetchMock = mockFetch();
    await triggerDeploy('proj-1', { sha: 'abc123' });
    const body = bodyOf(fetchMock) as Record<string, unknown>;
    expect(body).toEqual({ sha: 'abc123' });
    expect('force' in body).toBe(false);
  });

  it('{sha, force: true} → {sha, force: true} (Пересобрать)', async () => {
    const fetchMock = mockFetch();
    await triggerDeploy('proj-1', { sha: 'abc123', force: true });
    expect(bodyOf(fetchMock)).toEqual({ sha: 'abc123', force: true });
  });

  it('hits the right URL and returns the X-Deployment-Id header', async () => {
    const fetchMock = mockFetch();
    const result = await triggerDeploy('proj-1', { sha: 'abc123', force: true });
    const call = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(call[0]).toBe('/api/projects/proj-1/deploy');
    expect(result).toBe('dep-1');
  });
});
