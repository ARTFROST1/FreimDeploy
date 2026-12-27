import type { MiddlewareHandler } from 'hono';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const DEV_ORIGINS = ['http://localhost:5174', 'http://127.0.0.1:5174'];

function extraAllowedOrigins(): string[] {
  const raw = process.env.PORTAL_ALLOWED_ORIGINS;
  if (!raw) return [];
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Whether the Vite dev server's origins are trusted for cross-origin,
 * credentialed requests.
 *
 * FAIL-CLOSED, deliberately. This used to be `NODE_ENV !== 'production'`, which
 * meant an unset/renamed variable — `pnpm start`, a stale `.env`, a systemd
 * unit that forgot `Environment=NODE_ENV=production` — silently trusted
 * `http://localhost:5174` on a public deployment (audit MEDIUM: «Хардненинг
 * завязан на NODE_ENV !== 'production' и fail-open», naming
 * `client-portal/.../csrf.ts:4` explicitly). Now it takes an explicit opt-in,
 * and that opt-in is ignored outright when NODE_ENV *is* production, so it can
 * never weaken a real deployment even if it leaks into one.
 */
export function devCorsEnabled(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.PORTAL_DEV_CORS === '1';
}

export function allowedOrigins(): string[] {
  const extra = extraAllowedOrigins();
  return devCorsEnabled() ? [...DEV_ORIGINS, ...extra] : extra;
}

function urlHost(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).host;
  } catch {
    return null;
  }
}

export function csrfVerdict(input: {
  origin?: string;
  referer?: string;
  host?: string;
  allowed?: string[];
}): { ok: true } | { ok: false; message: string } {
  const { origin, referer, host } = input;
  if (!origin && !referer) return { ok: false, message: 'Отсутствует заголовок Origin' };

  const allowedHosts = new Set((input.allowed ?? []).map((o) => urlHost(o) ?? o));
  const matches = (value: string | undefined): boolean => {
    const h = urlHost(value);
    if (!h) return false;
    return h === host || allowedHosts.has(h);
  };

  if (matches(origin) || matches(referer)) return { ok: true };
  return { ok: false, message: 'Origin не совпадает' };
}

export const csrfProtection: MiddlewareHandler = async (c, next) => {
  if (SAFE_METHODS.has(c.req.method)) {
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
