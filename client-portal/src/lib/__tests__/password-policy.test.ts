import { describe, it, expect } from 'vitest';
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  WeakPasswordError,
  assertPasswordAcceptable,
  passwordField,
  passwordProblem,
} from '../password-policy.js';

describe('passwordProblem', () => {
  it('accepts a reasonable password', () => {
    for (const ok of [
      'correct horse battery staple',
      'Sn0wy-Larch-Vault-71',
      'фиолетовый-трактор-92',
    ]) {
      expect(passwordProblem(ok), ok).toBeNull();
    }
  });

  it(`rejects anything shorter than ${MIN_PASSWORD_LENGTH} characters`, () => {
    expect(passwordProblem('short')).toContain(String(MIN_PASSWORD_LENGTH));
    expect(passwordProblem('a'.repeat(MIN_PASSWORD_LENGTH - 1))).toBeTruthy();
  });

  it('rejects an absurdly long password (a hashing DoS, not a strong password)', () => {
    expect(passwordProblem('x'.repeat(MAX_PASSWORD_LENGTH + 1))).toContain(
      String(MAX_PASSWORD_LENGTH),
    );
  });

  it('rejects padding tricks that satisfy a length rule but nothing else', () => {
    // Whitespace padding.
    expect(passwordProblem(' '.repeat(20))).toBeTruthy();
    expect(passwordProblem('ab' + ' '.repeat(20))).toBeTruthy();
    // A single repeated character.
    expect(passwordProblem('aaaaaaaaaaaaaaaa')).toBeTruthy();
    expect(passwordProblem('abababababababab')).toBeTruthy();
  });

  it('rejects obvious words and keyboard runs, in either alphabet', () => {
    for (const weak of [
      'my-password-2026',
      'PASSWORD-for-cms',
      'qwerty-qwerty-1',
      'йцукен-йцукен-1',
      'frostdeploy-2026',
      'change-me-please',
      'мой-пароль-надежный',
      'admin-admin-admin-1',
    ]) {
      expect(passwordProblem(weak), weak).toBeTruthy();
    }
  });

  it('is case-insensitive about the weak-word list', () => {
    expect(passwordProblem('LetMeIn-Right-Now')).toBeTruthy();
  });

  it('returns a Russian, client-facing reason (never an English validator string)', () => {
    const problem = passwordProblem('short')!;
    expect(problem).toMatch(/[А-Яа-я]/);
  });
});

describe('assertPasswordAcceptable', () => {
  it('throws WeakPasswordError carrying the RU reason', () => {
    expect(() => assertPasswordAcceptable('short')).toThrow(WeakPasswordError);
    try {
      assertPasswordAcceptable('short');
    } catch (err) {
      expect((err as Error).message).toMatch(/[А-Яа-я]/);
    }
  });

  it('does nothing for an acceptable password', () => {
    expect(() => assertPasswordAcceptable('Sn0wy-Larch-Vault-71')).not.toThrow();
  });
});

describe('passwordField (zod)', () => {
  it('mirrors the service-level rule, so the route reports a 400 before any hashing', () => {
    expect(passwordField.safeParse('Sn0wy-Larch-Vault-71').success).toBe(true);
    expect(passwordField.safeParse('short').success).toBe(false);
    expect(passwordField.safeParse('my-password-2026').success).toBe(false);
    expect(passwordField.safeParse('').success).toBe(false);
    expect(passwordField.safeParse('x'.repeat(MAX_PASSWORD_LENGTH + 1)).success).toBe(false);
  });

  it('agrees with passwordProblem on every case it is asked about', () => {
    const samples = [
      'Sn0wy-Larch-Vault-71',
      'correct horse battery staple',
      'short',
      'my-password-2026',
      'aaaaaaaaaaaaaaaa',
      ' '.repeat(20),
      'x'.repeat(MAX_PASSWORD_LENGTH + 1),
    ];
    for (const sample of samples) {
      expect(passwordField.safeParse(sample).success, sample).toBe(
        passwordProblem(sample) === null,
      );
    }
  });
});
