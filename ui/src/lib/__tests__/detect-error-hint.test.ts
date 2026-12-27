import { describe, it, expect } from 'vitest';
import { detectErrorHint } from '../detect-error-hint';

describe('detectErrorHint', () => {
  it('timeout hint never mentions the token, and names the cause + safety of continuing manually', () => {
    const hint = detectErrorHint('DETECT_TIMEOUT');
    expect(hint).not.toContain('токен');
    expect(hint).toMatch(/большим/);
    expect(hint).toMatch(/безопасно/);
  });

  it('auth hint mentions the token', () => {
    expect(detectErrorHint('DETECT_AUTH')).toContain('токен');
  });

  it('rate_limit hint mentions the token as an optional mitigation', () => {
    expect(detectErrorHint('DETECT_RATE_LIMIT')).toContain('токен');
  });

  it('not_found hint talks about the repo/branch and never mentions the token (a 404 can mean "does not exist" just as easily as "private")', () => {
    const hint = detectErrorHint('DETECT_NOT_FOUND');
    expect(hint).toMatch(/ветк/);
    expect(hint).not.toContain('токен');
  });

  it('invalid_url hint points at the URL format, not the token', () => {
    const hint = detectErrorHint('DETECT_INVALID_URL');
    expect(hint).not.toContain('токен');
    expect(hint).toMatch(/github\.com\/owner\/repo/);
  });

  it('unknown code falls back to a generic hint that does not mention the token', () => {
    const hint = detectErrorHint('DETECT_FAILED');
    expect(hint).not.toContain('токен');
  });

  it('no code at all (network error, older server) falls back to the same generic hint', () => {
    const hint = detectErrorHint(undefined);
    expect(hint).not.toContain('токен');
  });
});
