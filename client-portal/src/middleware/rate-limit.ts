import { createHash } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

type RateLimitContext = Parameters<MiddlewareHandler>[0];

/** CMS-F4: раскладка лимитов по маршрутам и ключам (см. маунты в app.ts). */
export interface RateLimitOptions {
  /**
   * Ключ bucket'а вместо IP — например, хэш session-куки, чтобы офис за NAT
   * и две вкладки одного клиента не делили один bucket. `null` — fallback на
   * IP (анонимный запрос).
   */
  key?: (c: RateLimitContext) => string | null;
  /** true → запрос этим лимитером не считается и не ограничивается. */
  skip?: (c: RateLimitContext) => boolean;
}

/**
 * Ключ bucket'а из session-токена: sha256, не сырой токен — токены-секреты
 * не должны жить ключами долгоживущей Map. Пустой токен (куки нет) → null,
 * чтобы вызывающий лимитер упал обратно на IP. Pure + exported для тестов.
 */
export function sessionBucketKeyFromToken(token: string): string | null {
  if (!token) return null;
  return `s:${createHash('sha256').update(token).digest('base64url')}`;
}

const LOOPBACK = new Set(['127.0.0.1', '::1']);

function normalizeIp(ip: string): string {
  return ip.replace(/^::ffff:/, '').trim();
}

function isLoopback(ip: string): boolean {
  return LOOPBACK.has(normalizeIp(ip));
}

/**
 * Resolve the client IP to bucket the rate limiter on, in production this
 * portal always sits behind its own local reverse proxy — so keying on the
 * raw socket peer alone makes every client share the proxy's loopback
 * address and turns per-client limits (e.g. login attempts) into one global
 * bucket for everyone.
 *
 * `socketIp` is the un-spoofable TCP peer. `xff` is the raw X-Forwarded-For
 * header (or null). We only trust `xff` when the socket peer is loopback
 * (127.0.0.1 / ::1 / IPv4-mapped ::ffff:127.0.0.1) — i.e. the request came
 * through the portal's own local proxy. Otherwise the header is
 * attacker-controlled (an attacker could rotate it per request to dodge the
 * limit) and is ignored entirely. When trusted, we take the RIGHTMOST hop —
 * the address the proxy itself observed.
 *
 * This is a simplified, dependency-free version of the panel's trust model
 * (server/src/middleware/ip-whitelist.ts): no configurable extra trusted
 * proxies or CIDR ranges, since this app doesn't need that feature — just
 * "does this request come through our own local proxy or not".
 *
 * Pure + exported so the trust logic is unit-testable without simulating a
 * Hono request environment.
 */
export function resolveClientIp(socketIp: string, xff: string | null): string {
  const socket = normalizeIp(socketIp);
  if (!xff || !isLoopback(socket)) return socket;

  const hops = xff
    .split(',')
    .map((s) => normalizeIp(s))
    .filter(Boolean);
  return hops.length ? hops[hops.length - 1]! : socket;
}

function getClientIp(c: Parameters<MiddlewareHandler>[0]): string {
  const socketIp =
    (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket
      ?.remoteAddress ?? '';
  return resolveClientIp(socketIp, c.req.header('x-forwarded-for') ?? null) || 'unknown';
}

/** Потолок числа bucket-ов: ключи теперь бывают и сессионными, а поддельную
 *  куку можно ротировать на каждый запрос — без потолка это утечка памяти по
 *  команде атакующего. Map держит порядок вставки — выбрасывается старейший. */
const MAX_BUCKETS = 10_000;

export function createRateLimit(
  maxRequests: number,
  windowMs: number,
  opts: RateLimitOptions = {},
): MiddlewareHandler {
  const store = new Map<string, RateLimitEntry>();

  return async (c, next) => {
    if (opts.skip?.(c)) {
      await next();
      return;
    }

    const now = Date.now();
    for (const [key, entry] of store) {
      if (now > entry.resetAt) store.delete(key);
    }

    const bucketKey = opts.key?.(c) ?? getClientIp(c);
    const entry = store.get(bucketKey);

    if (!entry || now > entry.resetAt) {
      if (store.size >= MAX_BUCKETS) {
        const oldest = store.keys().next().value;
        if (oldest !== undefined) store.delete(oldest);
      }
      store.set(bucketKey, { count: 1, resetAt: now + windowMs });
      await next();
      return;
    }

    if (entry.count < maxRequests) {
      entry.count++;
      await next();
      return;
    }

    const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
    c.header('Retry-After', String(retryAfter));
    return c.json(
      {
        success: false,
        error: {
          code: 'TOO_MANY_REQUESTS',
          message: 'Слишком много запросов. Попробуйте позже.',
          // CMS-F4: фронт (api.ts) читает retryAfterSec только из ТЕЛА —
          // заголовок Retry-After до него не доезжает.
          retryAfterSec: retryAfter,
        },
      },
      429,
    );
  };
}
