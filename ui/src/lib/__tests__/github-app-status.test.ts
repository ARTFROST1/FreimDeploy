import { describe, it, expect } from 'vitest';
import { githubAppState, githubAppInstallUrl, githubAppCallbackNotice } from '../github-app-status';
import type { GithubAppStatus } from '@fd/shared';

function status(overrides: Partial<GithubAppStatus> = {}): GithubAppStatus {
  return {
    configured: false,
    appId: null,
    slug: null,
    htmlUrl: null,
    installationId: null,
    installed: false,
    onboarding: 'done',
    ...overrides,
  };
}

describe('githubAppState', () => {
  it('not-configured when nothing was ever created', () => {
    expect(githubAppState(status())).toBe('not-configured');
    expect(githubAppState(undefined)).toBe('not-configured');
    expect(githubAppState(null)).toBe('not-configured');
  });

  it('not-installed when created but installationId is still null', () => {
    expect(githubAppState(status({ configured: true, installed: false }))).toBe('not-installed');
  });

  it('installed once installationId is set', () => {
    expect(githubAppState(status({ configured: true, installed: true, installationId: 42 }))).toBe(
      'installed',
    );
  });
});

describe('githubAppInstallUrl', () => {
  it('builds the GitHub installations URL for the slug', () => {
    expect(githubAppInstallUrl('frostdeploy-abc123')).toBe(
      'https://github.com/apps/frostdeploy-abc123/installations/new',
    );
  });
});

describe('githubAppCallbackNotice', () => {
  it('installed=1 -> success', () => {
    expect(githubAppCallbackNotice(new URLSearchParams('installed=1'))).toEqual({
      kind: 'success',
      text: 'GitHub App установлено',
    });
  });

  it('installRequested=1 -> success (org approval pending)', () => {
    expect(githubAppCallbackNotice(new URLSearchParams('installRequested=1'))?.kind).toBe(
      'success',
    );
  });

  it.each(['state', 'exchange', 'install'])('error=%s -> error notice', (error) => {
    expect(githubAppCallbackNotice(new URLSearchParams(`error=${error}`))?.kind).toBe('error');
  });

  it('no relevant params -> null', () => {
    expect(githubAppCallbackNotice(new URLSearchParams())).toBeNull();
  });
});
