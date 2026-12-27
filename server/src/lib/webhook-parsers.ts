/**
 * Pure parsers for git-hosting push webhooks: which provider sent it, which
 * branch/commit it's for, and whether the commit message opts out of CI.
 * Adapted from dokploy (Apache-2.0) —
 * `_research/dokploy/apps/dokploy/pages/api/deploy/[refreshToken].ts:442-574`
 * (`extractHash`, `extractBranchName`, `extractCommitMessage`,
 * `getProviderByHeader`) — trimmed to the push-event fields task П1 needs
 * (no Docker/registry-package/Soft-Serve branches) and given TypeScript
 * types instead of `any`.
 */

export type WebhookProvider = 'github' | 'gitlab' | 'gitea' | 'bitbucket' | 'unknown';

export type WebhookEventKind = 'push' | 'ping' | 'other';

export interface ParsedWebhookPush {
  provider: WebhookProvider;
  branch: string | null;
  commitSha: string | null;
  commitMessage: string | null;
  skipCi: boolean;
}

/** Case-insensitive commit-message markers that opt a push out of auto-deploy. */
const SKIP_CI_MARKERS = ['[skip ci]', '[ci skip]', '[no ci]', '[skip cd]'];

function hasSkipCiMarker(message: string | null): boolean {
  if (!message) return false;
  const lower = message.toLowerCase();
  return SKIP_CI_MARKERS.some((marker) => lower.includes(marker));
}

/** Lowercase header lookup — mirrors how Hono/Node normalize header names. */
type Headers = Record<string, string | undefined>;

// адаптировано из dokploy (Apache-2.0): getProviderByHeader,
// _research/dokploy/apps/dokploy/pages/api/deploy/[refreshToken].ts:552-574
//
// ОТЛИЧИЕ ОТ ДОНОРА (§3.6): у Bitbucket сверяется РАВЕНСТВО заголовка, а не
// `includes('repo:push')`. Уязвимостью «содержит» здесь не было — Bitbucket
// всё равно уходит в единый 401, потому что схемы проверки подписи для него
// в `webhooks.ts` нет вовсе, и неверифицируемый push отвергается по
// умолчанию. Но опознаватель отправителя обязан отвечать на вопрос «кто это»,
// а не «похоже ли»: `evil repo:push`, `repo:pushed` и `repo:push:extra` — не
// Bitbucket, и называть их так значит держать в периметре утверждение,
// которое просто неверно. Остальные три провайдера опознаются по САМОМУ
// ФАКТУ своего заголовка (значение решает `webhookEventKind`); у Bitbucket
// имя заголовка общее по смыслу, поэтому различает именно значение.
export function detectProvider(headers: Headers): WebhookProvider {
  if (headers['x-github-event']) return 'github';
  if (headers['x-gitea-event']) return 'gitea';
  if (headers['x-gitlab-event']) return 'gitlab';
  if (headers['x-event-key'] === 'repo:push') return 'bitbucket';
  return 'unknown';
}

/**
 * Which kind of event this delivery is, for the routes that need to answer
 * "pong" to a ping and "ignored" to anything that isn't a push, without
 * parsing the body at all.
 */
export function webhookEventKind(headers: Headers): WebhookEventKind {
  const provider = detectProvider(headers);
  switch (provider) {
    case 'github':
      if (headers['x-github-event'] === 'ping') return 'ping';
      return headers['x-github-event'] === 'push' ? 'push' : 'other';
    case 'gitea':
      if (headers['x-gitea-event'] === 'ping') return 'ping';
      return headers['x-gitea-event'] === 'push' ? 'push' : 'other';
    case 'gitlab':
      return headers['x-gitlab-event'] === 'Push Hook' ? 'push' : 'other';
    case 'bitbucket':
      // После §3.6 `detectProvider` возвращает `bitbucket` только на точном
      // `repo:push`, так что else-ветка недостижима. Оставлена намеренно:
      // две функции сверяют значение независимо, и если опознавание однажды
      // снова расширят, эта не начнёт молча звать push'ем что попало.
      return headers['x-event-key'] === 'repo:push' ? 'push' : 'other';
    default:
      return 'other';
  }
}

/** Loosely-typed webhook body — providers disagree on shape, and we only read a few fields. */
type Body = Record<string, unknown> | null | undefined;

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

// адаптировано из dokploy (Apache-2.0): extractHash,
// _research/dokploy/apps/dokploy/pages/api/deploy/[refreshToken].ts:497-531
function extractCommitSha(provider: WebhookProvider, body: Body): string | null {
  const b = asRecord(body);
  switch (provider) {
    case 'github':
      return asString(asRecord(b.head_commit).id);
    case 'gitlab': {
      const checkoutSha = asString(b.checkout_sha);
      if (checkoutSha) return checkoutSha;
      const commits = asArray(b.commits);
      return asString(asRecord(commits[0]).id);
    }
    case 'gitea':
      return asString(b.after);
    case 'bitbucket': {
      const changes = asArray(asRecord(b.push).changes);
      const target = asRecord(asRecord(changes[0]).new).target;
      return asString(asRecord(target).hash);
    }
    default:
      return null;
  }
}

// адаптировано из dokploy (Apache-2.0): extractBranchName,
// _research/dokploy/apps/dokploy/pages/api/deploy/[refreshToken].ts:533-550
function extractBranch(provider: WebhookProvider, body: Body): string | null {
  const b = asRecord(body);
  switch (provider) {
    case 'github':
    case 'gitea':
    case 'gitlab': {
      const ref = asString(b.ref);
      return ref?.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    }
    case 'bitbucket': {
      const changes = asArray(asRecord(b.push).changes);
      return asString(asRecord(asRecord(changes[0]).new).name);
    }
    default:
      return null;
  }
}

// адаптировано из dokploy (Apache-2.0): extractCommitMessage (push-event
// subset — no Docker/registry-package branches),
// _research/dokploy/apps/dokploy/pages/api/deploy/[refreshToken].ts:442-495
function extractCommitMessage(provider: WebhookProvider, body: Body): string | null {
  const b = asRecord(body);
  switch (provider) {
    case 'github':
      return asString(asRecord(b.head_commit).message);
    case 'gitlab':
    case 'gitea': {
      const commits = asArray(b.commits);
      return asString(asRecord(commits[0]).message);
    }
    case 'bitbucket': {
      const changes = asArray(asRecord(b.push).changes);
      const target = asRecord(asRecord(changes[0]).new).target;
      return asString(asRecord(target).message);
    }
    default:
      return null;
  }
}

export function parseWebhookPush(headers: Headers, body: unknown): ParsedWebhookPush {
  const provider = detectProvider(headers);
  const commitMessage = extractCommitMessage(provider, body as Body);
  return {
    provider,
    branch: extractBranch(provider, body as Body),
    commitSha: extractCommitSha(provider, body as Body),
    commitMessage,
    skipCi: hasSkipCiMarker(commitMessage),
  };
}
