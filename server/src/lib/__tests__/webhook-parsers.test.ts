import { describe, it, expect } from 'vitest';
import { detectProvider, webhookEventKind, parseWebhookPush } from '../webhook-parsers.js';

describe('detectProvider', () => {
  it('detects github via x-github-event', () => {
    expect(detectProvider({ 'x-github-event': 'push' })).toBe('github');
  });

  it('detects gitea via x-gitea-event', () => {
    expect(detectProvider({ 'x-gitea-event': 'push' })).toBe('gitea');
  });

  it('detects gitlab via x-gitlab-event', () => {
    expect(detectProvider({ 'x-gitlab-event': 'Push Hook' })).toBe('gitlab');
  });

  it('detects bitbucket via x-event-key equal to repo:push', () => {
    expect(detectProvider({ 'x-event-key': 'repo:push' })).toBe('bitbucket');
  });

  /**
   * §3.6: раньше здесь стоял `includes('repo:push')`, донорский из dokploy.
   * Уязвимостью это не было — Bitbucket всё равно уходит в 401, потому что
   * схемы проверки подписи для него в `webhooks.ts` нет вовсе, — но
   * «содержит» и «есть» это разные утверждения, и оставлять более доброе из
   * них в опознавателе отправителя незачем.
   */
  it.each([
    ['подстрока внутри чужого значения', 'evil repo:push'],
    ['префикс настоящего ключа', 'repo:pushed'],
    ['ключ с хвостом', 'repo:push:extra'],
    ['другое событие Bitbucket', 'pullrequest:created'],
  ])('не опознаёт как bitbucket: %s', (_name, value) => {
    expect(detectProvider({ 'x-event-key': value })).toBe('unknown');
  });

  it('falls back to unknown when no recognized header is present', () => {
    expect(detectProvider({})).toBe('unknown');
  });
});

describe('webhookEventKind', () => {
  it('github push -> push', () => {
    expect(webhookEventKind({ 'x-github-event': 'push' })).toBe('push');
  });
  it('github ping -> ping', () => {
    expect(webhookEventKind({ 'x-github-event': 'ping' })).toBe('ping');
  });
  it('github pull_request -> other', () => {
    expect(webhookEventKind({ 'x-github-event': 'pull_request' })).toBe('other');
  });
  it('gitea push -> push', () => {
    expect(webhookEventKind({ 'x-gitea-event': 'push' })).toBe('push');
  });
  it('gitea ping -> ping', () => {
    expect(webhookEventKind({ 'x-gitea-event': 'ping' })).toBe('ping');
  });
  it('gitlab Push Hook -> push', () => {
    expect(webhookEventKind({ 'x-gitlab-event': 'Push Hook' })).toBe('push');
  });
  it('gitlab Issue Hook -> other', () => {
    expect(webhookEventKind({ 'x-gitlab-event': 'Issue Hook' })).toBe('other');
  });
  it('bitbucket repo:push -> push', () => {
    expect(webhookEventKind({ 'x-event-key': 'repo:push' })).toBe('push');
  });
  it('unknown provider -> other', () => {
    expect(webhookEventKind({})).toBe('other');
  });
});

describe('parseWebhookPush — github', () => {
  const headers = { 'x-github-event': 'push' };

  it('extracts branch/sha/message from a real-shaped GitHub push payload', () => {
    const body = {
      ref: 'refs/heads/main',
      head_commit: { id: 'a'.repeat(40), message: 'fix: typo' },
    };
    expect(parseWebhookPush(headers, body)).toEqual({
      provider: 'github',
      branch: 'main',
      commitSha: 'a'.repeat(40),
      commitMessage: 'fix: typo',
      skipCi: false,
    });
  });

  it('flags [skip ci] in the commit message', () => {
    const body = {
      ref: 'refs/heads/main',
      head_commit: { id: 'b'.repeat(40), message: 'docs: update readme [skip ci]' },
    };
    expect(parseWebhookPush(headers, body).skipCi).toBe(true);
  });

  it('flags [ci skip] case-insensitively', () => {
    const body = {
      ref: 'refs/heads/main',
      head_commit: { id: 'c'.repeat(40), message: 'chore: bump [CI SKIP]' },
    };
    expect(parseWebhookPush(headers, body).skipCi).toBe(true);
  });

  it('flags [no ci] and [skip cd]', () => {
    const noCi = {
      ref: 'refs/heads/main',
      head_commit: { id: 'd'.repeat(40), message: 'x [no ci]' },
    };
    const skipCd = {
      ref: 'refs/heads/main',
      head_commit: { id: 'e'.repeat(40), message: 'x [skip cd]' },
    };
    expect(parseWebhookPush(headers, noCi).skipCi).toBe(true);
    expect(parseWebhookPush(headers, skipCd).skipCi).toBe(true);
  });

  it('a branch delete (head_commit null) yields null sha, no crash', () => {
    const body = { ref: 'refs/heads/gone', head_commit: null };
    expect(parseWebhookPush(headers, body)).toEqual({
      provider: 'github',
      branch: 'gone',
      commitSha: null,
      commitMessage: null,
      skipCi: false,
    });
  });
});

describe('parseWebhookPush — gitea', () => {
  const headers = { 'x-gitea-event': 'push' };

  it('extracts branch/sha/message from a real-shaped Gitea push payload', () => {
    const body = {
      ref: 'refs/heads/develop',
      after: 'f'.repeat(40),
      commits: [{ message: 'feat: thing' }],
    };
    expect(parseWebhookPush(headers, body)).toEqual({
      provider: 'gitea',
      branch: 'develop',
      commitSha: 'f'.repeat(40),
      commitMessage: 'feat: thing',
      skipCi: false,
    });
  });
});

describe('parseWebhookPush — gitlab', () => {
  const headers = { 'x-gitlab-event': 'Push Hook' };

  it('prefers checkout_sha over commits[0].id', () => {
    const body = {
      ref: 'refs/heads/main',
      checkout_sha: '1'.repeat(40),
      commits: [{ id: '2'.repeat(40), message: 'ignored id' }],
    };
    const parsed = parseWebhookPush(headers, body);
    expect(parsed.commitSha).toBe('1'.repeat(40));
    expect(parsed.branch).toBe('main');
  });

  it('falls back to commits[0].id when checkout_sha is absent', () => {
    const body = {
      ref: 'refs/heads/main',
      commits: [{ id: '3'.repeat(40), message: 'gitlab commit' }],
    };
    const parsed = parseWebhookPush(headers, body);
    expect(parsed.commitSha).toBe('3'.repeat(40));
    expect(parsed.commitMessage).toBe('gitlab commit');
  });
});

describe('parseWebhookPush — bitbucket', () => {
  const headers = { 'x-event-key': 'repo:push' };

  it('extracts branch/sha/message from a real-shaped Bitbucket push payload', () => {
    const body = {
      push: {
        changes: [
          {
            new: {
              name: 'main',
              target: { hash: '4'.repeat(40), message: 'bitbucket commit' },
            },
          },
        ],
      },
    };
    expect(parseWebhookPush(headers, body)).toEqual({
      provider: 'bitbucket',
      branch: 'main',
      commitSha: '4'.repeat(40),
      commitMessage: 'bitbucket commit',
      skipCi: false,
    });
  });
});

describe('parseWebhookPush — unknown/malformed', () => {
  it('an unrecognized provider yields all-null fields, no throw', () => {
    expect(parseWebhookPush({}, {})).toEqual({
      provider: 'unknown',
      branch: null,
      commitSha: null,
      commitMessage: null,
      skipCi: false,
    });
  });

  it('a github payload with no ref/head_commit at all does not throw', () => {
    expect(parseWebhookPush({ 'x-github-event': 'push' }, {})).toEqual({
      provider: 'github',
      branch: null,
      commitSha: null,
      commitMessage: null,
      skipCi: false,
    });
  });

  it('a null body does not throw', () => {
    expect(parseWebhookPush({ 'x-github-event': 'push' }, null)).toEqual({
      provider: 'github',
      branch: null,
      commitSha: null,
      commitMessage: null,
      skipCi: false,
    });
  });
});
