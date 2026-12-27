import type { MiddlewareHandler } from 'hono';
import type { Role } from '@fd/shared';
import type { CurrentUserContext } from '../../middleware/auth.js';

/**
 * Test-only: put a caller on the context without going through a real login.
 *
 * Route tests mount a single router, not the whole middleware stack, so nothing
 * would set `c.get('user')` and every `requirePermission` gate would answer 403
 * — which is the CORRECT fail-closed behaviour and exactly why it needs an
 * explicit opt-in here rather than a default-allow in the middleware.
 *
 * Not a `.test.ts` file, so vitest's `src/**\/__tests__/**\/*.test.ts` include
 * pattern does not try to run it.
 */
export function withUser(
  overrides: Partial<CurrentUserContext> & { role?: Role } = {},
): MiddlewareHandler {
  const user: CurrentUserContext = {
    id: overrides.id ?? 'test-user-id',
    username: overrides.username ?? 'owner',
    displayName: overrides.displayName ?? 'Владелец',
    role: overrides.role ?? 'owner',
    sessionId: overrides.sessionId ?? 'test-session-id',
  };
  return async (c, next) => {
    c.set('user', user);
    await next();
  };
}
