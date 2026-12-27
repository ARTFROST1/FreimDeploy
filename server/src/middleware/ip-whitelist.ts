import type { MiddlewareHandler } from 'hono';
import type { DbClient } from '@fd/db';
import { getSetting } from '../services/settings-service.js';
import {
  PROXY_AUTH_HEADER,
  proxyAuthEnforced,
  validProxyAuthHeader,
} from '../security/proxy-auth.js';

/**
 * Optional IP allowlist for the whole panel. Empty/unset = allow everyone
 * (backwards compatible). Checked BEFORE auth, so a blocked IP can't even
 * attempt a login.
 *
 * Source-IP trust model (this is a security gate — getting it wrong means an
 * attacker sets `X-Forwarded-For` to a whitelisted IP and walks straight in):
 *
 *   - The REAL client IP is the TCP socket peer (`incoming.socket.remoteAddress`).
 *     It cannot be spoofed by an HTTP header.
 *   - `X-Forwarded-For` is consulted ONLY when the socket peer is a trusted
 *     proxy — i.e. the panel sits behind its own Caddy that we control. By
 *     default that means loopback (Caddy → panel on the same host). Extra
 *     proxies can be declared via PANEL_TRUSTED_PROXIES (comma/space list of
 *     IPs or CIDRs).
 *   - When trusted, we take the RIGHTMOST XFF hop that is not itself a trusted
 *     proxy — the last address the trusted chain actually observed.
 *
 * Health check is always allowed so monitoring keeps working.
 */

/**
 * EMPTY by default — no proxy is trusted unless the operator says so.
 *
 * This used to default to loopback, which sounds harmless but is not: the panel
 * shares a host with customer sites, and build/postinstall code for a local
 * server runs there too. Any local process could therefore
 * `curl -H 'X-Forwarded-For: <anything>' http://127.0.0.1:9000/...` and have
 * that value accepted as the client IP — landing every request in a fresh
 * rate-limit bucket (login throttle bypassed entirely) and satisfying the panel
 * IP allowlist by simply naming an allowed address (AUDIT Zone A HIGH).
 *
 * install.sh declares `PANEL_TRUSTED_PROXIES=127.0.0.1` explicitly, because
 * that install genuinely does put Caddy in front on loopback.
 */
const DEFAULT_TRUSTED_PROXIES: string[] = [];

export function parseWhitelist(raw: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Match an IP against a list of exact IPs or CIDR ranges (v4 + v6). */
export function ipAllowed(ip: string, list: string[]): boolean {
  if (list.length === 0) return true;
  const normalized = ip.replace(/^::ffff:/, ''); // IPv4-mapped IPv6
  for (const entry of list) {
    if (entry === normalized || entry === ip) return true;
    if (entry.includes('/') && cidrMatch(normalized, entry)) return true;
  }
  return false;
}

/**
 * Turn an IPv4 or IPv6 literal into a BigInt + its bit-width, or null if it
 * doesn't parse. IPv4 → 32 bits, IPv6 → 128 bits. IPv4-mapped IPv6 is stripped
 * upstream by normalizeIp, so here the two families never mix.
 */
function ipToBig(ip: string): { value: bigint; width: 32 | 128 } | null {
  if (ip.includes(':')) {
    const big = ipv6ToBig(ip);
    return big === null ? null : { value: big, width: 128 };
  }
  const octets = ip.split('.');
  if (octets.length !== 4) return null;
  let value = 0n;
  for (const o of octets) {
    if (!/^\d{1,3}$/.test(o)) return null;
    const n = Number(o);
    if (n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return { value, width: 32 };
}

/** Expand an IPv6 address (with optional `::`) to a 128-bit BigInt, or null. */
function ipv6ToBig(ip: string): bigint | null {
  const halves = ip.split('::');
  if (halves.length > 2) return null; // at most one `::`
  const parseGroups = (s: string): number[] | null => {
    if (s === '') return [];
    const parts = s.split(':');
    const out: number[] = [];
    for (const p of parts) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(p)) return null;
      out.push(parseInt(p, 16));
    }
    return out;
  };
  const head = parseGroups(halves[0] ?? '');
  const tail = halves.length === 2 ? parseGroups(halves[1] ?? '') : [];
  if (head === null || tail === null) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 0 : missing !== 0) return null;
  const groups = halves.length === 2 ? [...head, ...Array(missing).fill(0), ...tail] : head;
  if (groups.length !== 8) return null;
  let value = 0n;
  for (const g of groups) value = (value << 16n) | BigInt(g);
  return value;
}

/** Match an IP against a CIDR range, IPv4 and IPv6 alike. */
function cidrMatch(ip: string, cidr: string): boolean {
  const slash = cidr.lastIndexOf('/');
  if (slash === -1) return false;
  const range = cidr.slice(0, slash);
  const bits = Number(cidr.slice(slash + 1));
  if (!range || !Number.isInteger(bits) || bits < 0) return false;

  const ipBig = ipToBig(ip);
  const rangeBig = ipToBig(range);
  if (!ipBig || !rangeBig) return false;
  if (ipBig.width !== rangeBig.width) return false; // v4 vs v6 never match
  if (bits > ipBig.width) return false;

  const mask = bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << BigInt(ipBig.width - bits);
  return (ipBig.value & mask) === (rangeBig.value & mask);
}

function normalizeIp(ip: string): string {
  return ip.replace(/^::ffff:/, '').trim();
}

/** True when `ip` is one of the configured trusted reverse proxies. */
function isTrustedProxy(ip: string, trustedProxies: string[]): boolean {
  const n = normalizeIp(ip);
  for (const entry of trustedProxies) {
    if (entry === n || entry === ip) return true;
    if (entry.includes('/') && cidrMatch(n, entry)) return true;
  }
  return false;
}

/**
 * Resolve the client IP to enforce the whitelist against.
 *
 * `socketIp` is the un-spoofable TCP peer. `xff` is the raw X-Forwarded-For
 * header (or null). We only believe `xff` when the socket peer is a trusted
 * proxy; otherwise the header is attacker-controlled and ignored entirely.
 * Pure + exported so the trust logic is unit-testable.
 */
export function resolveClientIp(
  socketIp: string,
  xff: string | null,
  trustedProxies: string[] = DEFAULT_TRUSTED_PROXIES,
  proxyAuthenticated = true,
): string {
  const socket = normalizeIp(socketIp);
  if (!xff || !proxyAuthenticated || !isTrustedProxy(socket, trustedProxies)) return socket;

  // Walk the chain right-to-left, skipping hops that are themselves trusted
  // proxies; the first non-trusted address is the real client as seen by our
  // proxy layer. If every hop is trusted (or the header is empty), fall back
  // to the socket peer.
  const hops = xff
    .split(',')
    .map((s) => normalizeIp(s))
    .filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!isTrustedProxy(hops[i]!, trustedProxies)) return hops[i]!;
  }
  return socket;
}

function trustedProxiesFromEnv(): string[] {
  const extra = parseWhitelist(process.env.PANEL_TRUSTED_PROXIES ?? null);
  return [...DEFAULT_TRUSTED_PROXIES, ...extra];
}

/**
 * The un-spoofable client IP. Shared by the whitelist, the login rate limiter,
 * and the self-lockout guard so all three agree (see doc/AUDIT T0.4). The TCP
 * socket peer cannot be forged by a header; X-Forwarded-For is trusted only
 * behind a configured proxy.
 */
export function getClientIp(c: Parameters<MiddlewareHandler>[0]): string {
  const authenticated =
    !proxyAuthEnforced() || validProxyAuthHeader(c.req.header(PROXY_AUTH_HEADER));
  return resolveClientIp(
    socketPeer(c),
    c.req.header('x-forwarded-for') ?? null,
    trustedProxiesFromEnv(),
    authenticated,
  );
}

/** The raw TCP peer address, unforgeable by any header. '' when unavailable. */
export function socketPeer(c: Parameters<MiddlewareHandler>[0]): string {
  return (
    (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket
      ?.remoteAddress ?? ''
  );
}

/**
 * Whether this request came through a DECLARED trusted proxy, and therefore
 * whether its `X-Forwarded-*` headers may be believed.
 *
 * Used by the session-cookie Secure decision as well as the IP logic, so both
 * answer to one trust model. Fails CLOSED when the peer cannot be determined
 * (e.g. a unit-test request with no socket): an unknown peer is not trusted.
 */
export function isTrustedPeer(c: Parameters<MiddlewareHandler>[0]): boolean {
  const peer = normalizeIp(socketPeer(c));
  if (!peer) return false;
  if (!isTrustedProxy(peer, trustedProxiesFromEnv())) return false;
  return !proxyAuthEnforced() || validProxyAuthHeader(c.req.header(PROXY_AUTH_HEADER));
}

export const ipWhitelistMiddleware: MiddlewareHandler = async (c, next) => {
  if (c.req.path === '/health') return next();

  // /api/webhooks/deploy/* (task П1, review fix): an EXCLUSION, not an
  // entry to add to the list. /api/backups/health is a comparable "gate
  // authenticates itself a different way" case (its own bearer token) but
  // still sits behind this whitelist, because the external watchdog calling
  // it has a fixed, operator-known IP the owner can enter. A git-hosting
  // provider's webhook sender does not: GitHub alone publishes dozens of
  // wide, changing CIDR ranges, so there is no list an owner could
  // realistically keep in `panel_ip_whitelist` without either breaking
  // auto-deploy on the next range rotation or defeating the whitelist by
  // making it too broad to mean anything. The route already authenticates
  // every request itself via a per-project HMAC/token secret verified over
  // the raw body (server/src/routes/webhooks.ts) — enabling the whitelist
  // must not silently turn every configured auto-deploy off.
  if (c.req.path.startsWith('/api/webhooks/deploy/')) return next();

  // /api/webhooks/github-app (task П3): same exclusion, same reasoning — the
  // App-wide webhook is authenticated by its own HMAC secret
  // (server/src/routes/webhooks.ts), and GitHub's sender IPs are just as
  // unlistable as they are for the per-project webhooks above.
  if (c.req.path === '/api/webhooks/github-app') return next();

  const db: DbClient = c.get('db');
  const list = parseWhitelist(getSetting(db, 'panel_ip_whitelist'));
  if (list.length === 0) return next();

  const ip = getClientIp(c);
  if (ipAllowed(ip, list)) return next();

  return c.json({ success: false, error: { code: 'FORBIDDEN', message: 'IP not allowed' } }, 403);
};
