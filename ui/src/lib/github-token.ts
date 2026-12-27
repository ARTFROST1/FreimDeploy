/**
 * Shared helpers for rendering GitHub PAT health (status card, save feedback,
 * global banner) from the same {configured, valid, expiresAt} shape the
 * server returns from GET /api/settings/github-status and the githubToken
 * field of PUT /api/settings.
 */

const EXPIRY_WARNING_DAYS = 7;

/** Parses the server's expiresAt (e.g. "2026-10-27 12:00:00 UTC"). Returns
 * null when missing/unparseable so callers can fall back to the raw string.
 *
 * GitHub sends a space-separated, "T"-less UTC timestamp. `new Date()` parses
 * that in V8/Chrome but is historically flaky in WebKit/Safari (returns
 * Invalid Date), which would wrongly downgrade an already-expired token from
 * red to amber. So we first try a strict manual parse of that exact shape
 * (treated as UTC via Date.UTC), and only fall back to the native parser. */
export function parseGithubExpiry(expiresAt: string | null | undefined): Date | null {
  if (!expiresAt) return null;
  const m = expiresAt
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\s*UTC)?/i);
  if (m) {
    const [, y, mo, d, h, mi, s] = m;
    const ms = Date.UTC(+y!, +mo! - 1, +d!, +h!, +mi!, +s!);
    if (!Number.isNaN(ms)) return new Date(ms);
  }
  const d = new Date(expiresAt);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Whole days remaining until expiry (negative once past). */
export function daysUntil(date: Date): number {
  const diffMs = date.getTime() - Date.now();
  return Math.ceil(diffMs / (24 * 60 * 60 * 1000));
}

export function formatExpiryDate(date: Date): string {
  return date.toLocaleDateString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

export interface GithubTokenLike {
  /** Combined state: a PAT is stored OR the GitHub App is installed. */
  configured?: boolean;
  /** PAT health from the last save-time validation. App tokens are minted per
   * call and have no owner-visible validity/expiry, so these stay PAT-only. */
  valid: boolean | null;
  expiresAt: string | null;
  /**
   * The breakdown behind `configured` (QA F-7). Optional so a newer dist in
   * front of an older server keeps working: without it the summary falls back
   * to the flat, PAT-only reading it always had.
   */
  pat?: { configured: boolean };
  app?: { configured: boolean; installed: boolean };
}

export type GithubTokenSeverity = 'none' | 'ok' | 'warning' | 'error';

export interface GithubTokenSummary {
  severity: GithubTokenSeverity;
  /** Short human line, ready to render. */
  text: string;
}

/**
 * Classifies GitHub access health for the global banner / status displays.
 *
 * QA F-7/F-10: this used to reason about the PAT and nothing else, so a panel
 * whose GitHub App was installed on every repository read as «Токен не задан»
 * and the banner nagged about a credential the owner had deliberately removed.
 * The App does NOT replace the PAT — repositories outside the installation
 * still clone with it — so a dead PAT stays a real finding; it is just a
 * warning rather than a panel-wide outage while the App covers the rest.
 */
export function summarizeGithubToken(status: GithubTokenLike): GithubTokenSummary {
  const appInstalled = status.app?.installed === true;
  // Without the breakdown (older server), `configured` is the PAT flag it
  // always was.
  const patConfigured = status.pat?.configured ?? status.configured !== false;

  if (!patConfigured) {
    return appInstalled
      ? { severity: 'ok', text: 'Доступ через GitHub App' }
      : { severity: 'none', text: 'Доступ к GitHub не настроен' };
  }

  if (status.valid === false) {
    return appInstalled
      ? {
          severity: 'warning',
          text: 'GitHub отклонил токен — репозитории вне GitHub App недоступны',
        }
      : { severity: 'error', text: 'GitHub отклонил токен — обновите его' };
  }

  const expiry = parseGithubExpiry(status.expiresAt);
  if (status.expiresAt && !expiry) {
    // Unparseable — show the raw string rather than hide the information.
    return { severity: 'warning', text: `Истекает ${status.expiresAt}` };
  }

  if (expiry) {
    const days = daysUntil(expiry);
    const dateStr = formatExpiryDate(expiry);
    if (days < 0) {
      return appInstalled
        ? {
            severity: 'warning',
            text: `Токен истёк ${dateStr} — репозитории вне GitHub App недоступны`,
          }
        : { severity: 'error', text: `Истёк ${dateStr}` };
    }
    if (days < EXPIRY_WARNING_DAYS) {
      return { severity: 'warning', text: `Истекает ${dateStr} (осталось ${days} дн.)` };
    }
    return { severity: 'ok', text: `Истекает ${dateStr} (осталось ${days} дн.)` };
  }

  if (status.valid === true) {
    return { severity: 'ok', text: 'Токен действителен (без срока)' };
  }

  return { severity: 'none', text: 'Статус токена неизвестен' };
}
