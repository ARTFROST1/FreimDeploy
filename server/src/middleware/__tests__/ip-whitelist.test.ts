import { describe, it, expect, beforeEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import { setSetting } from '../../services/settings-service.js';
import {
  parseWhitelist,
  ipAllowed,
  resolveClientIp,
  ipWhitelistMiddleware,
} from '../ip-whitelist.js';

describe('parseWhitelist', () => {
  it('splits on commas and newlines, trims, drops empties', () => {
    expect(parseWhitelist('1.2.3.4, 5.6.7.8\n\n 9.9.9.9 ')).toEqual([
      '1.2.3.4',
      '5.6.7.8',
      '9.9.9.9',
    ]);
  });
  it('empty when unset', () => {
    expect(parseWhitelist(null)).toEqual([]);
    expect(parseWhitelist('')).toEqual([]);
  });
});

describe('ipAllowed', () => {
  it('allows everyone when the list is empty', () => {
    expect(ipAllowed('1.2.3.4', [])).toBe(true);
  });
  it('matches exact IPv4', () => {
    expect(ipAllowed('1.2.3.4', ['1.2.3.4'])).toBe(true);
    expect(ipAllowed('1.2.3.5', ['1.2.3.4'])).toBe(false);
  });
  it('matches CIDR ranges', () => {
    expect(ipAllowed('192.168.1.55', ['192.168.1.0/24'])).toBe(true);
    expect(ipAllowed('192.168.2.55', ['192.168.1.0/24'])).toBe(false);
    expect(ipAllowed('10.0.0.1', ['10.0.0.0/8'])).toBe(true);
    expect(ipAllowed('11.0.0.1', ['10.0.0.0/8'])).toBe(false);
  });
  it('/32 behaves like an exact match', () => {
    expect(ipAllowed('1.2.3.4', ['1.2.3.4/32'])).toBe(true);
    expect(ipAllowed('1.2.3.5', ['1.2.3.4/32'])).toBe(false);
  });
  it('normalizes IPv4-mapped IPv6', () => {
    expect(ipAllowed('::ffff:1.2.3.4', ['1.2.3.4'])).toBe(true);
  });
  it('matches exact IPv6', () => {
    expect(ipAllowed('2001:db8::1', ['2001:db8::1'])).toBe(true);
    expect(ipAllowed('2001:db8::2', ['2001:db8::1'])).toBe(false);
  });

  // AUDIT T2.3 — IPv6 CIDR used to be silently dropped (cidrMatch bailed on ':').
  it('matches IPv6 CIDR ranges', () => {
    expect(ipAllowed('2001:db8::abcd', ['2001:db8::/32'])).toBe(true);
    expect(ipAllowed('2001:db9::1', ['2001:db8::/32'])).toBe(false);
    expect(ipAllowed('fe80::1', ['fe80::/10'])).toBe(true);
    expect(ipAllowed('fec0::1', ['fe80::/10'])).toBe(false);
  });
  it('IPv6 /128 behaves like an exact match', () => {
    expect(ipAllowed('2001:db8::1', ['2001:db8::1/128'])).toBe(true);
    expect(ipAllowed('2001:db8::2', ['2001:db8::1/128'])).toBe(false);
  });
  it('IPv6 ::/0 matches any IPv6 address', () => {
    expect(ipAllowed('2001:db8::1', ['::/0'])).toBe(true);
    expect(ipAllowed('fe80::abcd', ['::/0'])).toBe(true);
  });
  it('never cross-matches IPv4 against an IPv6 CIDR and vice versa', () => {
    expect(ipAllowed('1.2.3.4', ['::/0'])).toBe(false);
    expect(ipAllowed('2001:db8::1', ['0.0.0.0/0'])).toBe(false);
  });
  it('an IPv4-mapped IPv6 client still matches an IPv4 CIDR', () => {
    expect(ipAllowed('::ffff:192.168.1.5', ['192.168.1.0/24'])).toBe(true);
  });
  it('ignores a malformed CIDR entry instead of throwing', () => {
    expect(ipAllowed('2001:db8::1', ['2001:db8:::/32'])).toBe(false);
    expect(ipAllowed('1.2.3.4', ['1.2.3.4/33'])).toBe(false);
    expect(ipAllowed('1.2.3.4', ['garbage/8'])).toBe(false);
  });
});

describe('resolveClientIp (anti-spoofing)', () => {
  it('ignores X-Forwarded-For from an untrusted peer (direct connection)', () => {
    // Attacker connects directly and forges a whitelisted IP in the header.
    expect(resolveClientIp('9.9.9.9', '1.2.3.4')).toBe('9.9.9.9');
  });
  it('uses the socket peer when there is no XFF', () => {
    expect(resolveClientIp('9.9.9.9', null)).toBe('9.9.9.9');
  });
  it('normalizes IPv4-mapped IPv6 socket addresses', () => {
    expect(resolveClientIp('::ffff:9.9.9.9', null)).toBe('9.9.9.9');
  });
  it('does NOT trust XFF from loopback unless loopback is declared a proxy', () => {
    // Loopback used to be trusted implicitly. That made the client IP forgeable
    // from any local process — including build/postinstall code for a
    // local-server project — which defeated both the IP allowlist and every
    // rate limiter (AUDIT Zone A HIGH). Trust is now opt-in.
    expect(resolveClientIp('127.0.0.1', '1.2.3.4')).toBe('127.0.0.1');
    expect(resolveClientIp('::1', '1.2.3.4')).toBe('::1');
  });
  it('trusts XFF once the peer is explicitly declared a trusted proxy', () => {
    // What install.sh writes: PANEL_TRUSTED_PROXIES=127.0.0.1, because that
    // install really does put Caddy in front on loopback.
    expect(resolveClientIp('127.0.0.1', '1.2.3.4', ['127.0.0.1'])).toBe('1.2.3.4');
    expect(resolveClientIp('::1', '1.2.3.4', ['::1'])).toBe('1.2.3.4');
  });
  it('ignores XFF from a declared proxy when the hop is not authenticated', () => {
    expect(resolveClientIp('127.0.0.1', '1.2.3.4', ['127.0.0.1'], false)).toBe('127.0.0.1');
  });

  /**
   * Why PANEL_TRUSTED_PROXIES is not optional in practice.
   *
   * Opt-in trust is the right default, but forgetting to declare the loopback
   * Caddy has two consequences that both bite the operator rather than an
   * attacker. Observed on the live host, where an install predating the variable
   * never received it: `frostdeploy update` re-runs prepare-host.sh but never
   * install.sh, so prepare-host.sh now tops the line up.
   */
  it('without a declared proxy, every request through Caddy looks like loopback', () => {
    // The audit trail exists to spot a foreign IP on a successful login. Logging
    // 127.0.0.1 for all of them means it can never do that job.
    expect(resolveClientIp('127.0.0.1', '203.0.113.9')).toBe('127.0.0.1');
  });

  it('...which turns the panel IP allowlist into a lockout', () => {
    // The operator allowlists their own address; every request still resolves to
    // loopback, which is not on the list, so the feature meant to protect them
    // answers 403 to them and nobody else.
    const operatorAllowlist = ['203.0.113.9'];
    const seenWithoutTrust = resolveClientIp('127.0.0.1', '203.0.113.9');
    const seenWithTrust = resolveClientIp('127.0.0.1', '203.0.113.9', ['127.0.0.1']);

    expect(ipAllowed(seenWithoutTrust, operatorAllowlist)).toBe(false);
    expect(ipAllowed(seenWithTrust, operatorAllowlist)).toBe(true);
  });
  it('takes the rightmost non-proxy hop through the trusted chain', () => {
    // client -> edge proxy (10.0.0.2, trusted) -> local Caddy (127.0.0.1)
    expect(resolveClientIp('127.0.0.1', '1.2.3.4, 10.0.0.2', ['127.0.0.1', '10.0.0.2'])).toBe(
      '1.2.3.4',
    );
  });
  it('cannot be tricked by an inner spoofed hop when the peer is untrusted', () => {
    expect(resolveClientIp('8.8.8.8', '1.2.3.4, 127.0.0.1')).toBe('8.8.8.8');
  });
  it('falls back to the socket peer when every XFF hop is a trusted proxy', () => {
    expect(resolveClientIp('127.0.0.1', '127.0.0.1')).toBe('127.0.0.1');
  });
});

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

/**
 * Review fix (task П1): `/api/webhooks/deploy/*` must stay reachable when the
 * owner turns on `panel_ip_whitelist` — a git-hosting provider has no fixed
 * IP an owner could enter, unlike `/api/backups/health`'s watchdog. Exercises
 * the real middleware (not just the pure helpers above) mounted in a minimal
 * Hono app, with an active (non-empty) allowlist that would 403 anything else.
 */
describe('ipWhitelistMiddleware — /api/webhooks/deploy/* exclusion', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    // A non-empty list is what actually turns the gate on — parseWhitelist([])
    // means "allow everyone", so the exclusion is only meaningfully tested
    // against a whitelist that would otherwise reject this request.
    setSetting(db, 'panel_ip_whitelist', '203.0.113.9');
  });

  function makeApp() {
    const app = new Hono<{ Variables: { db: DbClient } }>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      await next();
    });
    app.use('/api/*', ipWhitelistMiddleware);
    app.post('/api/webhooks/deploy/:projectId', (c) => c.json({ status: 'queued' }, 202));
    app.get('/api/other', (c) => c.json({ ok: true }));
    return app;
  }

  it('passes a webhook request through even with an active whitelist and no matching IP', async () => {
    const app = makeApp();
    const res = await app.request('/api/webhooks/deploy/p1', { method: 'POST' });
    // The in-memory test transport has no real socket peer, so this request
    // would 403 under the ordinary whitelist path — passing proves the
    // exclusion fired, not that the IP happened to match.
    expect(res.status).toBe(202);
  });

  it('still enforces the whitelist for an ordinary /api/* route', async () => {
    const app = makeApp();
    const res = await app.request('/api/other');
    expect(res.status).toBe(403);
  });
});
