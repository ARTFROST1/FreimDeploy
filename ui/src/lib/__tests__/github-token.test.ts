import { describe, it, expect, vi, afterEach } from 'vitest';
import { summarizeGithubToken, parseGithubExpiry, daysUntil } from '../github-token';

const NOW = new Date('2026-08-28T12:00:00Z');

function inDays(n: number): string {
  const d = new Date(NOW.getTime() + n * 24 * 60 * 60 * 1000);
  return `${d.toISOString().slice(0, 10)} 12:00:00 UTC`;
}

afterEach(() => {
  vi.useRealTimers();
});

function freeze() {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
}

describe('parseGithubExpiry', () => {
  it('reads GitHub’s space-separated UTC stamp without relying on Date()', () => {
    expect(parseGithubExpiry('2026-10-27 12:00:00 UTC')?.toISOString()).toBe(
      '2026-10-27T12:00:00.000Z',
    );
  });

  it('returns null for missing/garbage input', () => {
    expect(parseGithubExpiry(null)).toBeNull();
    expect(parseGithubExpiry('не дата')).toBeNull();
  });
});

describe('daysUntil', () => {
  it('goes negative once the date has passed', () => {
    freeze();
    expect(daysUntil(new Date(NOW.getTime() - 3 * 24 * 3600_000))).toBeLessThan(0);
  });
});

// QA F-7/F-10: /github-status now answers for BOTH credentials. A panel whose
// GitHub App is installed on every repository is fully configured with no PAT
// at all — the old summary called that "Токен не задан" and the banner nagged
// about a token the owner had deliberately removed.
describe('summarizeGithubToken — GitHub App aware', () => {
  it('reports App access when the App is installed and no PAT is stored', () => {
    const summary = summarizeGithubToken({
      configured: true,
      valid: null,
      expiresAt: null,
      pat: { configured: false },
      app: { configured: true, installed: true },
    });
    expect(summary.severity).toBe('ok');
    expect(summary.text).toMatch(/GitHub App/);
  });

  it('reports nothing configured when neither credential is present', () => {
    const summary = summarizeGithubToken({
      configured: false,
      valid: null,
      expiresAt: null,
      pat: { configured: false },
      app: { configured: false, installed: false },
    });
    expect(summary.severity).toBe('none');
  });

  it('an App that was created but never installed grants no access', () => {
    const summary = summarizeGithubToken({
      configured: false,
      valid: null,
      expiresAt: null,
      pat: { configured: false },
      app: { configured: true, installed: false },
    });
    expect(summary.severity).toBe('none');
  });

  it('still calls a dead PAT an error when the App cannot cover for it', () => {
    const summary = summarizeGithubToken({
      configured: true,
      valid: false,
      expiresAt: null,
      pat: { configured: true },
      app: { configured: false, installed: false },
    });
    expect(summary.severity).toBe('error');
  });

  // The App is not a replacement for the PAT (F-10): repositories outside the
  // installation still clone with the PAT, so a dead PAT is a real problem —
  // just not a panel-wide outage.
  it('downgrades a dead PAT to a warning when the App is installed', () => {
    const summary = summarizeGithubToken({
      configured: true,
      valid: false,
      expiresAt: null,
      pat: { configured: true },
      app: { configured: true, installed: true },
    });
    expect(summary.severity).toBe('warning');
    expect(summary.text).toMatch(/GitHub App/);
  });

  it('warns about an imminent PAT expiry and is calm about a distant one', () => {
    freeze();
    const soon = summarizeGithubToken({
      configured: true,
      valid: true,
      expiresAt: inDays(2),
      pat: { configured: true },
      app: { configured: false, installed: false },
    });
    expect(soon.severity).toBe('warning');

    const later = summarizeGithubToken({
      configured: true,
      valid: true,
      expiresAt: inDays(60),
      pat: { configured: true },
      app: { configured: false, installed: false },
    });
    expect(later.severity).toBe('ok');
  });

  // Back-compat: a status object without the pat/app breakdown (an older
  // server behind a newer dist) must keep behaving exactly as before.
  it('falls back to the flat shape when pat/app are absent', () => {
    expect(summarizeGithubToken({ configured: false, valid: null, expiresAt: null }).severity).toBe(
      'none',
    );
    expect(summarizeGithubToken({ configured: true, valid: false, expiresAt: null }).severity).toBe(
      'error',
    );
  });
});
