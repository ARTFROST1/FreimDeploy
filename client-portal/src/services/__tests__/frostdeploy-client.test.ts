import { describe, it, expect, vi, afterEach } from 'vitest';
import { encrypt } from '../../lib/crypto.js';
import { triggerRedeploy, fetchDeployStatus } from '../frostdeploy-client.js';
import type { PortalClient } from '../client-service.js';

const ENCRYPTION_KEY = 'k'.repeat(32);

function fakeClient(): PortalClient {
  return {
    id: 'client1',
    email: 'client@example.com',
    passwordHash: 'unused',
    frostdeployBaseUrl: 'http://localhost:9000',
    frostdeployProjectId: 'proj1',
    frostdeployApiKeyEncrypted: encrypt('fdkey123', ENCRYPTION_KEY),
    githubPatEncrypted: encrypt('ghp_pat', ENCRYPTION_KEY),
    repoOwner: 'acme',
    repoName: 'demo',
    branch: 'main',
    contentRoot: null,
    siteUrl: 'https://demo.example.com',
    mustChangePassword: false,
    totpSecret: null,
    totpEnabled: false,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('triggerRedeploy', () => {
  it('calls the FrostDeploy portal redeploy endpoint with the decrypted key', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: { deploymentId: 'd1', jobId: 'j1', coalesced: false },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await triggerRedeploy(fakeClient(), ENCRYPTION_KEY);

    expect(result).toEqual({ deploymentId: 'd1', jobId: 'j1', coalesced: false });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://localhost:9000/api/portal/projects/proj1/redeploy');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer fdkey123');
  });

  it("throws with FrostDeploy's own error message on failure", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ success: false, error: { message: 'No commits found' } }), {
          status: 400,
        }),
      ),
    );
    await expect(triggerRedeploy(fakeClient(), ENCRYPTION_KEY)).rejects.toThrow('No commits found');
  });
});

describe('fetchDeployStatus', () => {
  it('calls the FrostDeploy portal status endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: { status: 'success' } }), {
        status: 200,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchDeployStatus(fakeClient(), ENCRYPTION_KEY);

    expect(result).toEqual({ status: 'success' });
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe('http://localhost:9000/api/portal/projects/proj1/status');
  });
});
