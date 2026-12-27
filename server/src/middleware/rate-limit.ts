import type { MiddlewareHandler } from 'hono';
import { getClientIp } from './ip-whitelist.js';

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

/**
 * Apply a middleware to ONE http method on a path that serves several.
 *
 * `app.use(path, mw)` in Hono is method-agnostic, and some paths mix a cheap
 * read with an expensive or brute-forceable write — task П6, review I3:
 * `GET /api/projects/:id/database` draws the project card, while `DELETE` on
 * the exact same path re-verifies the caller's password before dropping a
 * database. Throttling the pair together means choosing which of the two to
 * get wrong: five reads a minute breaks the page, a hundred deletes a minute
 * is a password oracle at the generic rate.
 */
export function onlyForMethod(method: string, mw: MiddlewareHandler): MiddlewareHandler {
  return async (c, next) => (c.req.method === method ? mw(c, next) : next());
}

export function createRateLimit(maxRequests: number, windowMs: number): MiddlewareHandler {
  const store = new Map<string, RateLimitEntry>();

  return async (c, next) => {
    const now = Date.now();

    // Clean expired entries
    for (const [key, entry] of store) {
      if (now > entry.resetAt) {
        store.delete(key);
      }
    }

    // Un-spoofable source IP — a header-based key lets an attacker rotate it
    // per request to defeat the limit (doc/AUDIT T0.4).
    const ip = getClientIp(c) || 'unknown';

    const entry = store.get(ip);

    if (!entry || now > entry.resetAt) {
      store.set(ip, { count: 1, resetAt: now + windowMs });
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
          message: 'Too many requests. Try again later.',
        },
      },
      429,
    );
  };
}
