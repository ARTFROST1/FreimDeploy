import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { sha256, leadingZeroBits, meetsDifficulty, solveChallenge } from '../pow';

const encoder = new TextEncoder();

describe('sha256 (hand-written, must match the platform implementation)', () => {
  // The whole captcha depends on the browser and the server computing the SAME
  // digest, so pin this against Node's crypto rather than trusting the transcription.
  const cases = [
    '',
    'a',
    'abc',
    'The quick brown fox jumps over the lazy dog',
    'x'.repeat(55), // one byte short of needing a second block
    'x'.repeat(56), // exactly forces a second block
    'x'.repeat(57),
    'x'.repeat(64),
    'x'.repeat(1000),
    'ключ с юникодом 🔐',
  ];

  for (const input of cases) {
    it(`matches node:crypto for ${JSON.stringify(input.slice(0, 24))}${input.length > 24 ? `… (${input.length})` : ''}`, () => {
      const mine = Buffer.from(sha256(encoder.encode(input))).toString('hex');
      const theirs = createHash('sha256').update(input, 'utf8').digest('hex');
      expect(mine).toBe(theirs);
    });
  }
});

describe('leadingZeroBits', () => {
  it('counts bits, not bytes', () => {
    expect(leadingZeroBits(new Uint8Array([0xff]))).toBe(0);
    expect(leadingZeroBits(new Uint8Array([0x7f]))).toBe(1);
    expect(leadingZeroBits(new Uint8Array([0x01]))).toBe(7);
    expect(leadingZeroBits(new Uint8Array([0x00, 0xff]))).toBe(8);
    expect(leadingZeroBits(new Uint8Array([0x00, 0x0f]))).toBe(12);
    expect(leadingZeroBits(new Uint8Array([0x00, 0x00, 0x80]))).toBe(16);
  });
});

describe('solveChallenge', () => {
  it('finds a nonce that satisfies the difficulty', async () => {
    const challenge = 'a'.repeat(32);
    const solution = await solveChallenge(challenge, 10);
    expect(meetsDifficulty(challenge, solution, 10)).toBe(true);
  });

  it('reports progress and finishes at 1', async () => {
    const seen: number[] = [];
    const challenge = 'b'.repeat(32);
    await solveChallenge(challenge, 12, { onProgress: (f) => seen.push(f) });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[seen.length - 1]).toBe(1);
    expect(Math.max(...seen)).toBeLessThanOrEqual(1);
  });

  it('gives up rather than hanging forever when the target is unreachable', async () => {
    await expect(solveChallenge('c'.repeat(32), 32, { maxIterations: 500 })).rejects.toThrow(
      /проверку браузера/,
    );
  });

  it('agrees with an independent digest on the exact hash input format', () => {
    // `challenge + solution`, no separator — the server assumes precisely this.
    const challenge = 'd'.repeat(32);
    const solution = 'xyz';
    const expected = createHash('sha256').update(`${challenge}${solution}`, 'utf8').digest();
    const bits = leadingZeroBits(new Uint8Array(expected));
    expect(meetsDifficulty(challenge, solution, bits)).toBe(true);
    expect(meetsDifficulty(challenge, solution, bits + 1)).toBe(false);
  });
});
