import type { MiddlewareHandler } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { createHash, timingSafeEqual } from 'node:crypto';

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * Pure predicate so the loopback boundary check is unit-testable without
 * simulating a real Node socket (same pattern as resolveClientIp in
 * rate-limit.ts). `undefined` (address could not be determined) is treated
 * as untrusted, not loopback.
 */
export function isLoopbackAddress(address: string | undefined): boolean {
  return address !== undefined && LOOPBACK_ADDRESSES.has(address);
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/** Strips a trailing :port, respecting IPv6 bracket form ("[::1]:9100" -> "::1"). */
function stripHostPort(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith('[')) {
    const closeBracket = trimmed.indexOf(']');
    return closeBracket === -1 ? trimmed : trimmed.slice(1, closeBracket);
  }
  // A bare (bracket-less) IPv6 literal has 2+ colons (e.g. "::1") — only a
  // single colon means "host:port", so splitting on any colon would mangle
  // IPv6. Hostnames/IPv4 never contain a colon except before the port.
  const colonCount = (trimmed.match(/:/g) ?? []).length;
  return colonCount === 1 ? trimmed.slice(0, trimmed.indexOf(':')) : trimmed;
}

/**
 * Pure predicate, exported for the same unit-testability reason as
 * isLoopbackAddress. `undefined`/empty is untrusted, not loopback
 * (fail-closed).
 */
export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  return LOOPBACK_HOSTS.has(stripHostPort(hostHeader).toLowerCase());
}

function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

/**
 * Guards /admin/*: this API provisions clients from decrypted secrets and
 * must never be reachable except as a loopback call from the panel carrying
 * the shared PORTAL_ADMIN_TOKEN. Both sides of the token comparison are
 * hashed to a fixed-length sha256 digest before timingSafeEqual — comparing
 * raw strings of different lengths throws instead of just returning false,
 * which would otherwise leak token length to a timing/error-based probe.
 */
export function createAdminAuthMiddleware(adminToken: string): MiddlewareHandler {
  const expectedHash = hashToken(adminToken);

  return async (c, next) => {
    // In production Caddy terminates TLS and reverse-proxies the public
    // hostname (e.g. cms.<domain>) to 127.0.0.1:9100, so an EXTERNAL request
    // arrives here with a loopback TCP peer too — the peer-address check
    // alone is illusory behind that proxy, it only ever sees Caddy's local
    // socket. The panel calls this API directly as http://127.0.0.1:9100/...,
    // so Host is a loopback literal ONLY for that legitimate caller; anything
    // Caddy forwards keeps the public Host header instead. Requiring BOTH
    // checks closes the gap: a Caddy-proxied public request fails the Host
    // check, and a direct external hit to :9100 with a forged loopback Host
    // still fails the peer check.
    const { remote } = getConnInfo(c);
    if (!isLoopbackAddress(remote.address) || !isLoopbackHost(c.req.header('host'))) {
      return c.json(
        { success: false, error: { code: 'FORBIDDEN', message: 'Loopback only' } },
        403,
      );
    }

    const header = c.req.header('authorization') ?? '';
    const [scheme, token] = header.split(' ');
    const valid = scheme === 'Bearer' && !!token && timingSafeEqual(hashToken(token), expectedHash);
    if (!valid) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } },
        401,
      );
    }

    await next();
  };
}
