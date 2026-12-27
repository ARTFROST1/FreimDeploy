import { describe, it, expect } from 'vitest';
import { csrfVerdict } from '../csrf.js';

// AUDIT T2.2 — CSRF must be enforced in every environment, not disabled
// whenever NODE_ENV !== 'production'. These tests pin the pure verdict logic.

describe('csrfVerdict', () => {
  it('passes a same-origin request (Origin host === Host)', () => {
    expect(csrfVerdict({ origin: 'https://panel.example.com', host: 'panel.example.com' })).toEqual(
      {
        ok: true,
      },
    );
  });

  it('passes when only Referer matches the host', () => {
    expect(
      csrfVerdict({ referer: 'https://panel.example.com/settings', host: 'panel.example.com' }),
    ).toEqual({ ok: true });
  });

  it('rejects a cross-origin Origin', () => {
    const v = csrfVerdict({ origin: 'https://evil.example.com', host: 'panel.example.com' });
    expect(v.ok).toBe(false);
  });

  it('rejects when neither Origin nor Referer is present', () => {
    const v = csrfVerdict({ host: 'panel.example.com' });
    expect(v).toEqual({ ok: false, message: 'Missing Origin header' });
  });

  it('accepts an explicitly allowed (dev) origin even when it differs from Host', () => {
    // Vite dev server → changeOrigin proxy: Origin :5173, Host :9000.
    expect(
      csrfVerdict({
        origin: 'http://localhost:5173',
        host: 'localhost:9000',
        allowed: ['http://localhost:5173'],
      }),
    ).toEqual({ ok: true });
  });

  it('an allowed origin that is not sent still does not pass a cross-origin request', () => {
    const v = csrfVerdict({
      origin: 'http://localhost:9999',
      host: 'localhost:9000',
      allowed: ['http://localhost:5173'],
    });
    expect(v.ok).toBe(false);
  });

  it('rejects a malformed Origin header', () => {
    const v = csrfVerdict({ origin: 'not a url', host: 'panel.example.com' });
    expect(v.ok).toBe(false);
  });
});
