import { describe, it, expect } from 'vitest';
import {
  DEFAULT_REDIRECT_STATUS,
  REDIRECT_STATUS_CODES,
  REDIRECT_STATUS_OPTIONS,
  isPermanentRedirect,
  isRedirectStatus,
} from '../redirect-status.js';

/**
 * QA F-43. Умолчание — единственная причина существования этого модуля, поэтому
 * оно проверяется буквально: любое место, которое захочет «своё» умолчание,
 * должно сначала сломать этот тест.
 */
describe('умолчание редиректа', () => {
  it('307 — временный, а не постоянный', () => {
    expect(DEFAULT_REDIRECT_STATUS).toBe(307);
    expect(isPermanentRedirect(DEFAULT_REDIRECT_STATUS)).toBe(false);
  });

  it('умолчание входит в список допустимых кодов', () => {
    expect(isRedirectStatus(DEFAULT_REDIRECT_STATUS)).toBe(true);
  });

  it('умолчание предложено первым — оно же и предвыбрано в панели', () => {
    expect(REDIRECT_STATUS_OPTIONS[0]?.value).toBe(DEFAULT_REDIRECT_STATUS);
  });
});

describe('isPermanentRedirect', () => {
  it('кэшируемые навсегда — 301 и 308', () => {
    expect(isPermanentRedirect(301)).toBe(true);
    expect(isPermanentRedirect(308)).toBe(true);
  });

  it('перепроверяемые каждый раз — 302 и 307', () => {
    expect(isPermanentRedirect(302)).toBe(false);
    expect(isPermanentRedirect(307)).toBe(false);
  });
});

describe('список кодов', () => {
  it('варианты и коды описывают одно и то же множество', () => {
    expect(REDIRECT_STATUS_OPTIONS.map((o) => o.value).sort()).toEqual(
      [...REDIRECT_STATUS_CODES].sort(),
    );
  });

  it('признак permanent в вариантах совпадает с функцией', () => {
    for (const option of REDIRECT_STATUS_OPTIONS) {
      expect(option.permanent).toBe(isPermanentRedirect(option.value));
    }
  });

  it('чужие коды не считаются кодами редиректа', () => {
    expect(isRedirectStatus(200)).toBe(false);
    expect(isRedirectStatus(303)).toBe(false);
  });
});
