import { describe, it, expect } from 'vitest';
import { BUILD_EXPOSED_PREFIXES, isBuildExposed } from '../build-exposed.js';

describe('isBuildExposed', () => {
  it('matches every declared prefix at the start of the key', () => {
    for (const prefix of BUILD_EXPOSED_PREFIXES) {
      expect(isBuildExposed(`${prefix}X`)).toBe(true);
    }
  });

  it('is anchored — a prefix appearing mid-key does not count', () => {
    expect(isBuildExposed('MY_PUBLIC_X')).toBe(false);
    expect(isBuildExposed('XPUBLIC_X')).toBe(false);
  });

  it('is case-sensitive', () => {
    expect(isBuildExposed('public_x')).toBe(false);
    expect(isBuildExposed('Vite_x')).toBe(false);
  });

  it('rejects keys with no matching prefix', () => {
    expect(isBuildExposed('SECRET_TOKEN')).toBe(false);
    expect(isBuildExposed('')).toBe(false);
  });
});
