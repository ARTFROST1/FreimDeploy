import { describe, it, expect } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { leadingZeroBits, sha256, sha256Hex, solvePow } from '../pow';
import {
  hashesTo,
  leadingZeroBits as serverLeadingZeroBits,
  issueChallenge,
  verifySolution,
  clearConsumedChallenges,
} from '../../../src/lib/pow-captcha.js';

/**
 * The login form's proof-of-work runs on a hand-written SHA-256 (see the WHY in
 * pow.ts: WebCrypto's Promise-based digest is an order of magnitude slower for a
 * ~260 000-iteration search, and its awaits are microtasks that never let the
 * browser paint). Hand-written crypto is only acceptable if it is pinned to a
 * reference, so this file pins it to Node's — and then pins the whole solver to
 * the SERVER's verifier, which is the property that actually matters: a client
 * that solves a puzzle the server then rejects is a login form nobody can use.
 */
describe('sha256 (browser implementation)', () => {
  const nodeHex = (input: string | Uint8Array) =>
    createHash('sha256')
      .update(typeof input === 'string' ? Buffer.from(input, 'ascii') : Buffer.from(input))
      .digest('hex');

  it('matches Node’s crypto for the edge-case lengths around the padding boundary', () => {
    // 55/56/57 and 63/64/65 are where the block padding rules change — the
    // classic place a hand-rolled implementation is wrong.
    for (const length of [0, 1, 3, 54, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000]) {
      const input = 'a'.repeat(length);
      expect(sha256Hex(input), `length ${length}`).toBe(nodeHex(input));
    }
  });

  it('matches Node’s crypto for the published one-block vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('matches Node’s crypto for random byte arrays', () => {
    for (let i = 0; i < 50; i++) {
      const bytes = randomBytes(1 + ((i * 37) % 200));
      expect(Buffer.from(sha256(bytes)).toString('hex')).toBe(nodeHex(bytes));
    }
  });
});

describe('leadingZeroBits', () => {
  it('agrees with the server’s counter — a disagreement would make login impossible', () => {
    for (let i = 0; i < 200; i++) {
      const digest = randomBytes(32);
      expect(leadingZeroBits(new Uint8Array(digest))).toBe(serverLeadingZeroBits(digest));
    }
  });

  it('counts bits, not bytes', () => {
    expect(leadingZeroBits(new Uint8Array([0xff]))).toBe(0);
    expect(leadingZeroBits(new Uint8Array([0x0f]))).toBe(4);
    expect(leadingZeroBits(new Uint8Array([0x00, 0x0f]))).toBe(12);
  });
});

describe('solvePow', () => {
  it('produces a nonce the SERVER accepts', async () => {
    clearConsumedChallenges();
    const secret = 'p'.repeat(48);
    // 10 bits: ~1k hashes, fast, and still a real search.
    const challenge = issueChallenge(secret, { difficulty: 10 });

    const { nonce } = await solvePow(challenge.challenge, challenge.difficulty);

    // The client's own arithmetic says it solved it…
    expect(
      leadingZeroBits(sha256(Buffer.from(challenge.challenge + nonce, 'ascii'))),
    ).toBeGreaterThanOrEqual(challenge.difficulty);
    // …the server's independent implementation agrees…
    expect(serverLeadingZeroBits(hashesTo(challenge.challenge, nonce))).toBeGreaterThanOrEqual(
      challenge.difficulty,
    );
    // …and the full verification passes.
    expect(verifySolution(secret, { ...challenge, nonce })).toEqual({ ok: true });
  });

  it('reports monotonic progress and finishes at 1', async () => {
    const seen: number[] = [];
    await solvePow('00'.repeat(16), 12, (fraction) => seen.push(fraction));

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.at(-1)).toBe(1);
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i]!).toBeGreaterThanOrEqual(seen[i - 1]!);
    }
    // Never claims completion mid-search: the estimate is clamped below 1.
    for (const fraction of seen.slice(0, -1)) expect(fraction).toBeLessThanOrEqual(0.99);
  });

  it('solves difficulty 0 immediately', async () => {
    const { nonce, attempts } = await solvePow('deadbeef', 0);
    expect(nonce).toBe('0');
    expect(attempts).toBe(1);
  });
});
