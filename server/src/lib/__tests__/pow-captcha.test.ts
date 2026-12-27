import { describe, it, expect, beforeEach } from 'vitest';
import {
  __resetSpentChallenges,
  issueChallenge,
  meetsDifficulty,
  solveChallenge,
  verifySolution,
} from '../pow-captcha';

/**
 * Заведомо НЕподходящее решение для этого челленджа (§3.48).
 *
 * Литерал вроде `'wrong'` — это ставка, а не проверка: при difficulty 8 у
 * произвольной строки ~1/256 шанс случайно оказаться валидной, и тест
 * «неудачная попытка не сжигает челлендж» падал примерно раз на две сотни
 * прогонов. Причина структурная, не гонка: снизить difficulty ради скорости и
 * одновременно полагаться на случайную строку нельзя — это одно и то же
 * допущение с двух сторон.
 *
 * Поэтому решение подбирается ПРОВЕРКОЙ, тем же предикатом, что и в
 * продакшн-коде: перебираем, пока не найдём строку, которая difficulty точно
 * НЕ берёт. При difficulty 8 первая же попытка проходит с вероятностью 255/256,
 * так что цикл практически всегда однократный.
 */
function insufficientSolution(challenge: string, difficulty: number): string {
  for (let i = 0; i < 1000; i++) {
    const candidate = `wrong-${i}`;
    if (!meetsDifficulty(challenge, candidate, difficulty)) return candidate;
  }
  throw new Error('не удалось подобрать заведомо неподходящее решение');
}

describe('pow-captcha', () => {
  beforeEach(() => {
    __resetSpentChallenges();
  });

  it('issues a signed, unexpired challenge', () => {
    const c = issueChallenge();
    expect(c.challenge).toMatch(/^[0-9a-f]{32}$/);
    expect(c.difficulty).toBeGreaterThan(0);
    expect(c.expiresAt).toBeGreaterThan(Date.now());
    expect(c.sig).toMatch(/^[0-9a-f]{64}$/);
  });

  it('accepts a genuine solution', () => {
    // Low difficulty keeps the test fast; the mechanism is identical.
    const c = issueChallenge(8);
    const solution = solveChallenge(c.challenge, c.difficulty);
    expect(verifySolution({ ...c, solution })).toEqual({ ok: true });
  });

  it('rejects a solution that does not meet the difficulty', () => {
    const c = issueChallenge(20);
    expect(
      verifySolution({ ...c, solution: insufficientSolution(c.challenge, c.difficulty) }),
    ).toEqual({ ok: false, reason: 'insufficient-work' });
  });

  it('rejects a forged challenge the server never issued', () => {
    const c = issueChallenge(8);
    const forged = { ...c, challenge: 'f'.repeat(32) };
    const solution = solveChallenge(forged.challenge, forged.difficulty);
    expect(verifySolution({ ...forged, solution })).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('rejects a tampered difficulty (attacker lowering the cost)', () => {
    const c = issueChallenge(20);
    const cheap = { ...c, difficulty: 1 };
    const solution = solveChallenge(cheap.challenge, 1);
    expect(verifySolution({ ...cheap, solution })).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('rejects an expired challenge', () => {
    const c = issueChallenge(8);
    const solution = solveChallenge(c.challenge, c.difficulty);
    expect(verifySolution({ ...c, solution }, c.expiresAt + 1)).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('is one-time: the same solved challenge cannot be replayed', () => {
    const c = issueChallenge(8);
    const solution = solveChallenge(c.challenge, c.difficulty);
    expect(verifySolution({ ...c, solution })).toEqual({ ok: true });
    expect(verifySolution({ ...c, solution })).toEqual({ ok: false, reason: 'already-used' });
  });

  it('a failed attempt does NOT consume the challenge', () => {
    // Otherwise a typo'd password would force the user to re-solve the PoW.
    const c = issueChallenge(8);
    const wrong = insufficientSolution(c.challenge, c.difficulty);
    expect(verifySolution({ ...c, solution: wrong })).toEqual({
      ok: false,
      reason: 'insufficient-work',
    });
    const solution = solveChallenge(c.challenge, c.difficulty);
    expect(verifySolution({ ...c, solution })).toEqual({ ok: true });
  });

  it('rejects malformed payloads without throwing', () => {
    const c = issueChallenge(8);
    const bad: Array<Record<string, unknown>> = [
      {},
      { ...c },
      { ...c, solution: '' },
      { ...c, solution: 'x'.repeat(64) },
      { ...c, challenge: 'not-hex', solution: 'x' },
      { ...c, difficulty: 0, solution: 'x' },
      { ...c, difficulty: 99, solution: 'x' },
      { ...c, expiresAt: 'soon', solution: 'x' },
      { ...c, sig: 123, solution: 'x' },
    ];
    for (const payload of bad) {
      const v = verifySolution(payload);
      expect(v.ok).toBe(false);
    }
  });

  it('meetsDifficulty counts leading zero BITS, not bytes', () => {
    // A digest with 8 leading zero bits satisfies 8 but not 9.
    let found: { c: string; s: string } | null = null;
    const c = 'a'.repeat(32);
    for (let i = 0; i < 100_000 && !found; i++) {
      const s = i.toString(36);
      if (meetsDifficulty(c, s, 8) && !meetsDifficulty(c, s, 12)) found = { c, s };
    }
    expect(found).not.toBeNull();
    expect(meetsDifficulty(found!.c, found!.s, 8)).toBe(true);
    expect(meetsDifficulty(found!.c, found!.s, 12)).toBe(false);
  });
});
