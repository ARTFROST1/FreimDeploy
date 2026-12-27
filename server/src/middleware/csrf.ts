import type { MiddlewareHandler } from 'hono';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Dev-only default origins. In development the UI runs on the Vite dev server
 * (:5173) and talks to the API through a `changeOrigin` proxy, so the browser
 * sends `Origin: http://localhost:5173` while the API sees `Host: localhost:9000`
 * — a legitimate mismatch. We whitelist those origins instead of turning the
 * whole CSRF gate off (which used to happen for any non-production NODE_ENV, a
 * real hole on staging boxes). Extra origins can be added via
 * PANEL_ALLOWED_ORIGINS (comma/space separated).
 */
const DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

function extraAllowedOrigins(): string[] {
  const raw = process.env.PANEL_ALLOWED_ORIGINS;
  if (!raw) return [];
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * The set of extra origins accepted in addition to a same-origin request.
 *
 * Dev origins are OPT-IN via FD_DEV_CORS=1 (the same switch that enables
 * credentialed CORS in index.ts). Keying them off `NODE_ENV !== 'production'`
 * fails open: any deployment that loses the env var silently starts trusting
 * http://localhost:5173 for state-changing requests (AUDIT Zone A LOW).
 */
export function allowedOrigins(): string[] {
  const extra = extraAllowedOrigins();
  return process.env.FD_DEV_CORS === '1' ? [...DEV_ORIGINS, ...extra] : extra;
}

/** Extract the `host` portion of a URL, or null if it doesn't parse. */
function urlHost(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).host;
  } catch {
    return null;
  }
}

/**
 * Pure CSRF verdict for an unsafe request. Same-origin passes (Origin/Referer
 * host equals the request Host); otherwise the Origin/Referer must be on the
 * allowlist. A request with neither Origin nor Referer is rejected. Exported so
 * the trust logic is unit-testable without spinning up Hono.
 */
export function csrfVerdict(input: {
  origin?: string;
  referer?: string;
  host?: string;
  allowed?: string[];
}): { ok: true } | { ok: false; message: string } {
  const { origin, referer, host } = input;
  if (!origin && !referer) return { ok: false, message: 'Missing Origin header' };

  const allowedHosts = new Set((input.allowed ?? []).map((o) => urlHost(o) ?? o));
  const matches = (value: string | undefined): boolean => {
    const h = urlHost(value);
    if (!h) return false;
    return h === host || allowedHosts.has(h);
  };

  if (matches(origin) || matches(referer)) return { ok: true };
  return { ok: false, message: 'Origin mismatch' };
}

export const csrfProtection: MiddlewareHandler = async (c, next) => {
  if (SAFE_METHODS.has(c.req.method)) {
    await next();
    return;
  }

  // /api/portal/* is authenticated by a bearer token, not a cookie — CSRF
  // exploits ambient browser credentials, which a server-to-server bearer
  // call never carries. Same-origin/Referer checks would only ever reject
  // these legitimate calls (no browser Origin header on a server fetch).
  //
  // /api/webhooks/deploy/* (task П1): same reasoning — GitHub/GitLab/Gitea
  // send no Origin/Referer at all, and the route authenticates itself via a
  // per-project HMAC/token secret over the raw body, not a cookie.
  //
  // /api/webhooks/github-app (task П3): identical reasoning, App-wide
  // webhook secret instead of a per-project one.
  if (
    c.req.path.startsWith('/api/portal/') ||
    c.req.path.startsWith('/api/webhooks/deploy/') ||
    c.req.path === '/api/webhooks/github-app'
  ) {
    await next();
    return;
  }

  const verdict = csrfVerdict({
    origin: c.req.header('origin'),
    referer: c.req.header('referer'),
    host: c.req.header('host'),
    allowed: allowedOrigins(),
  });

  if (!verdict.ok) {
    return c.json({ success: false, error: { code: 'FORBIDDEN', message: verdict.message } }, 403);
  }

  await next();
};
