import { describe, expect, it } from 'vitest';

import { spaCacheControl } from '../spa-cache.js';

/**
 * Политика кэша SPA. Раньше жила приватно в портале (CMS-F33) — панель той
 * же дыры не закрывала, хотя именно она ставится на чужие серверы и
 * обновляет себя сама. Копию заводить нельзя: две политики кэширования
 * разъедутся молча.
 */
describe('spaCacheControl', () => {
  it('оболочка SPA — no-cache (кэшируется, но перепроверяется)', () => {
    expect(spaCacheControl('/', 'text/html; charset=utf-8')).toBe('no-cache');
    expect(spaCacheControl('/servers/1', 'text/html')).toBe('no-cache');
  });

  it('хэшированный ассет — год и immutable', () => {
    expect(spaCacheControl('/assets/index-TxZ0pG_s.js', 'text/javascript')).toBe(
      'public, max-age=31536000, immutable',
    );
    expect(spaCacheControl('/assets/index-abc123.css', 'text/css')).toBe(
      'public, max-age=31536000, immutable',
    );
  });

  it('путь важнее content-type: /assets/ побеждает text/html', () => {
    expect(spaCacheControl('/assets/index-abc.js', 'text/html')).toBe(
      'public, max-age=31536000, immutable',
    );
  });

  it('всё остальное — без заголовка', () => {
    expect(spaCacheControl('/favicon.ico', 'image/x-icon')).toBeNull();
    expect(spaCacheControl('/robots.txt', 'text/plain')).toBeNull();
    expect(spaCacheControl('/icon-512.png', null)).toBeNull();
  });
});
