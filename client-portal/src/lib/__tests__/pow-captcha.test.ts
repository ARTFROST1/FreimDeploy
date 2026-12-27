import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import {
  clearConsumedChallenges,
  configuredDifficulty,
  DEFAULT_DIFFICULTY,
  hashesTo,
  issueChallenge,
  leadingZeroBits,
  solveChallenge,
  verifySolution,
} from '../pow-captcha.js';

const SECRET = 'p'.repeat(48);

describe('leadingZeroBits', () => {
  it('counts zero BITS, not bytes', () => {
    expect(leadingZeroBits(Buffer.from([0xff]))).toBe(0);
    expect(leadingZeroBits(Buffer.from([0x80]))).toBe(0);
    expect(leadingZeroBits(Buffer.from([0x7f]))).toBe(1);
    expect(leadingZeroBits(Buffer.from([0x01]))).toBe(7);
    expect(leadingZeroBits(Buffer.from([0x00, 0x01]))).toBe(15);
    expect(leadingZeroBits(Buffer.from([0x00, 0x00, 0xff]))).toBe(16);
  });
});

describe('hashesTo', () => {
  it('is plain sha256 of challenge concatenated with nonce', () => {
    expect(hashesTo('abc', 'def').toString('hex')).toBe(
      createHash('sha256').update('abcdef').digest('hex'),
    );
  });
});

describe('configuredDifficulty', () => {
  const saved = {
    difficulty: process.env.PORTAL_POW_DIFFICULTY,
    nodeEnv: process.env.NODE_ENV,
  };

  afterEach(() => {
    if (saved.difficulty === undefined) delete process.env.PORTAL_POW_DIFFICULTY;
    else process.env.PORTAL_POW_DIFFICULTY = saved.difficulty;
    process.env.NODE_ENV = saved.nodeEnv;
  });

  it('defaults to 18 bits', () => {
    delete process.env.PORTAL_POW_DIFFICULTY;
    expect(configuredDifficulty()).toBe(DEFAULT_DIFFICULTY);
  });

  it('honours the env knob outside production', () => {
    process.env.NODE_ENV = 'test';
    process.env.PORTAL_POW_DIFFICULTY = '4';
    expect(configuredDifficulty()).toBe(4);
  });

  it('clamps the knob UP in production, so it can never switch the captcha off', () => {
    process.env.NODE_ENV = 'production';
    process.env.PORTAL_POW_DIFFICULTY = '1';
    expect(configuredDifficulty()).toBe(18);
  });
});

describe('issueChallenge / verifySolution', () => {
  beforeEach(() => {
    clearConsumedChallenges();
  });

  const solved = (difficulty = 8) => {
    const challenge = issueChallenge(SECRET, { difficulty });
    return { ...challenge, nonce: solveChallenge(challenge.challenge, difficulty) };
  };

  it('accepts a correctly solved, unexpired, correctly signed challenge', () => {
    expect(verifySolution(SECRET, solved())).toEqual({ ok: true });
  });

  it('rejects a malformed solution', () => {
    expect(verifySolution(SECRET, undefined)).toEqual({ ok: false, reason: 'malformed' });
    expect(verifySolution(SECRET, { challenge: 'nothex' })).toEqual({
      ok: false,
      reason: 'malformed',
    });
    // A pathologically long nonce is a cheap DoS on the hash — bounded.
    expect(verifySolution(SECRET, { ...solved(), nonce: 'x'.repeat(65) })).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('rejects a solution signed with a different secret', () => {
    expect(verifySolution('another-secret-entirely', solved())).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('rejects a tampered difficulty — the signature covers it', () => {
    const s = solved(8);
    expect(verifySolution(SECRET, { ...s, difficulty: 1 })).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('rejects an expired challenge', () => {
    const challenge = issueChallenge(SECRET, { difficulty: 8, ttlMs: 1_000, now: 0 });
    const nonce = solveChallenge(challenge.challenge, challenge.difficulty);
    expect(verifySolution(SECRET, { ...challenge, nonce }, 500)).toEqual({ ok: true });

    clearConsumedChallenges();
    expect(verifySolution(SECRET, { ...challenge, nonce }, 2_000)).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('rejects an unsolved nonce', () => {
    const challenge = issueChallenge(SECRET, { difficulty: 24 });
    expect(verifySolution(SECRET, { ...challenge, nonce: 'nope' })).toEqual({
      ok: false,
      reason: 'unsolved',
    });
  });

  it('spends a challenge on first success, so it cannot be replayed', () => {
    const s = solved();
    expect(verifySolution(SECRET, s)).toEqual({ ok: true });
    expect(verifySolution(SECRET, s)).toEqual({ ok: false, reason: 'replayed' });
  });

  it('does NOT spend a challenge on a wrong nonce — a typo must not cost the user their puzzle', () => {
    // 16 bits: high enough that the deliberately-wrong nonce below essentially
    // never solves it by accident, low enough that the real solve at the end of
    // the test is ~65k hashes rather than 16 million.
    const challenge = issueChallenge(SECRET, { difficulty: 16 });
    expect(verifySolution(SECRET, { ...challenge, nonce: 'wrong' }).ok).toBe(false);

    // The same challenge, now actually solved, still works.
    const nonce = solveChallenge(challenge.challenge, challenge.difficulty);
    expect(verifySolution(SECRET, { ...challenge, nonce })).toEqual({ ok: true });
  });

  it('issues a distinct challenge every time', () => {
    const a = issueChallenge(SECRET);
    const b = issueChallenge(SECRET);
    expect(a.challenge).not.toBe(b.challenge);
    expect(a.challenge).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('solveChallenge', () => {
  it('finds a nonce whose digest really has the required leading zero bits', () => {
    const challenge = issueChallenge(SECRET, { difficulty: 12 });
    const nonce = solveChallenge(challenge.challenge, 12);
    expect(leadingZeroBits(hashesTo(challenge.challenge, nonce))).toBeGreaterThanOrEqual(12);
  });

  it('gives up rather than spinning forever when no nonce is reachable', () => {
    expect(() => solveChallenge('deadbeef', 32, 100)).toThrow(/No nonce found/);
  });
});
