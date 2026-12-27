import type { Context } from 'hono';
import { setCookie, deleteCookie, getCookie } from 'hono/cookie';

/**
 * The portal's session cookie: name, flags, and the single place that decides
 * whether `Secure` is set.
 *
 * WHY `__Host-`. The portal lives on `cms.<platform_domain>` while every
 * client's own site lives on `<project>.<platform_domain>` — and clients
 * commit their own JavaScript to those sites BY DESIGN. Without the prefix,
 * client A's site can set `portal_session=<A's token>; Domain=.<platform>`,
 * which the browser then also sends to `cms.<platform>`; client B, already
 * logged in, silently starts operating inside A's tenant (audit: «Cookie
 * перекрывается с sibling-субдомена»). Host-prefixed cookies are the only
 * mechanism that structurally forbids that: the browser itself refuses to
 * store a `__Host-`-prefixed cookie that carries a `Domain` attribute, so a
 * sibling subdomain cannot write one at all.
 *
 * The prefix is only honoured when the cookie is also `Secure` with
 * `Path=/` and no `Domain` — which is why `Secure` is unconditional in
 * production rather than derived from the (spoofable, and in practice absent)
 * `x-forwarded-proto` header the old code trusted.
 */

const HOST_PREFIXED_NAME = '__Host-portal_session';
/**
 * Name used ONLY on the plain-http dev escape hatch: a `__Host-` cookie
 * without `Secure` is rejected outright by the browser, so on
 * `http://localhost` the prefix has to come off together with the flag —
 * otherwise `pnpm dev` cannot log in at all.
 */
const DEV_NAME = 'portal_session';

/**
 * Dev-only escape hatch for `http://localhost:5174` + `http://localhost:9100`,
 * where nothing can be `Secure`. Deliberately an OPT-IN flag rather than
 * `NODE_ENV !== 'production'`: the audit's recurring finding was hardening
 * that fails OPEN on a missing/renamed env var, and `NODE_ENV` is exactly the
 * variable that goes missing (`pnpm start`, a stale `.env`). Ignored outright
 * when NODE_ENV *is* production, so it can never weaken a real deployment.
 */
export function allowInsecureCookies(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.PORTAL_INSECURE_COOKIES === '1';
}

/**
 * `Secure` on the session cookie: true unless the dev escape hatch above is
 * explicitly set (and it cannot be set in production).
 *
 * NOTE what is NOT consulted: `x-forwarded-proto`. The old code derived `secure`
 * from exactly that header — `secure: c.req.header('x-forwarded-proto') ===
 * 'https'` — which is how a production portal ended up handing out
 * non-`Secure` session cookies whenever the proxy did not set the header
 * (audit: «Cookie Secure выводится из непроверенного x-forwarded-proto; нет
 * __Host-»). It is also request-scoped, so two requests could disagree, and a
 * `Set-Cookie` that clears a cookie only works if its attributes MATCH the
 * ones it was written with. Config-only, whole-process decision instead.
 */
export function useSecureCookie(): boolean {
  if (process.env.NODE_ENV === 'production') return true;
  return !allowInsecureCookies();
}

/**
 * The cookie name in force for this process. Depends on configuration only
 * (never on a per-request header), so the name written by `setSessionCookie`
 * is always the name `readSessionToken` looks for.
 */
export function sessionCookieName(): string {
  return allowInsecureCookies() ? DEV_NAME : HOST_PREFIXED_NAME;
}

/** The opaque session token from the request's cookie, or '' when absent. */
export function readSessionToken(c: Context): string {
  return getCookie(c, sessionCookieName()) ?? '';
}

/**
 * `maxAge` deliberately matches the session's ABSOLUTE lifetime
 * (session-service `ABSOLUTE_TTL_MS`) and not the idle one: the idle timeout
 * is enforced server-side against `last_seen_at`, and a cookie that outlived
 * its row is simply an unknown token. Making the browser drop it at the
 * absolute deadline just avoids sending a token that can no longer work.
 */
export function setSessionCookie(c: Context, token: string, absoluteTtlMs: number): void {
  setCookie(c, sessionCookieName(), token, {
    ...cookieAttributes(),
    maxAge: Math.floor(absoluteTtlMs / 1000),
  });
}

/**
 * Attributes shared by writing and clearing the cookie. `secure` and `path`
 * MUST be repeated on the delete: a `Set-Cookie` whose attributes differ from
 * the original does not overwrite it — and hono refuses outright to serialize a
 * `__Host-`-named cookie without `Secure`, which would make every
 * clear-the-cookie path (logout, a dead session) a 500.
 */
function cookieAttributes() {
  return {
    httpOnly: true,
    sameSite: 'Lax' as const,
    secure: useSecureCookie(),
    path: '/' as const,
  };
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, sessionCookieName(), cookieAttributes());
}
