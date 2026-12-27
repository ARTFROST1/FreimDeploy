import { describe, it, expect } from 'vitest';
import {
  RELEASE_VERSION_PATTERN,
  compareReleaseVersions,
  isReleaseVersion,
  normalizeReleaseTag,
} from '../release-version.js';

describe('release-version', () => {
  it('форма — та же, что у scripts/release.sh и app-version.ts', () => {
    for (const ok of ['0.19.0', '1.2.3', '0.20.0-rc.7'])
      expect(RELEASE_VERSION_PATTERN.test(ok)).toBe(true);
    for (const bad of ['v0.19.0', '0.19', 'dev', '0.19.0-beta', '', '0.19.0\n'])
      expect(isReleaseVersion(bad)).toBe(false);
  });
  it('normalizeReleaseTag снимает v и отвергает мусор', () => {
    expect(normalizeReleaseTag('v0.20.0')).toBe('0.20.0');
    expect(normalizeReleaseTag('0.20.0-rc.1')).toBe('0.20.0-rc.1');
    expect(normalizeReleaseTag('latest')).toBeNull();
    expect(normalizeReleaseTag('v../etc')).toBeNull();
  });
  it('сравнивает числами, не строками', () => {
    expect(compareReleaseVersions('0.9.0', '0.10.0')).toBe(-1);
    expect(compareReleaseVersions('1.0.0', '0.99.99')).toBe(1);
    expect(compareReleaseVersions('0.19.0', '0.19.0')).toBe(0);
  });
  it('rc меньше релиза той же тройки, rc сравниваются номером', () => {
    expect(compareReleaseVersions('0.19.0-rc.3', '0.19.0')).toBe(-1);
    expect(compareReleaseVersions('0.19.0', '0.19.0-rc.3')).toBe(1);
    expect(compareReleaseVersions('0.19.0-rc.2', '0.19.0-rc.10')).toBe(-1);
  });
  it('невалидная строка — исключение, а не «равно»', () => {
    expect(() => compareReleaseVersions('dev', '0.1.0')).toThrow();
  });
});
