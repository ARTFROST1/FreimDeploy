/**
 * Русское склонение при числительном. Тест здесь не ради самой функции —
 * ради того, чтобы её не «упростили» до `n === 1 ? a : b`: на 60 релизах,
 * 21 дне и 14 сайтах такое упрощение врёт в трёх местах из четырёх.
 */
import { describe, expect, it } from 'vitest';
import { plural } from '../utils';

const RELEASE: [string, string, string] = ['релиз', 'релиза', 'релизов'];

describe('plural', () => {
  it('единственное — только на 1, 21, 101', () => {
    for (const n of [1, 21, 101, 1001]) expect(plural(n, RELEASE)).toBe('релиз');
  });

  it('2–4 и их хвосты', () => {
    for (const n of [2, 3, 4, 22, 33, 104]) expect(plural(n, RELEASE)).toBe('релиза');
  });

  it('5–20 и хвосты на 0 и 5–9', () => {
    for (const n of [0, 5, 9, 20, 60, 100]) expect(plural(n, RELEASE)).toBe('релизов');
  });

  it('11–14 — исключение, а не хвост', () => {
    for (const n of [11, 12, 13, 14, 111, 112]) expect(plural(n, RELEASE)).toBe('релизов');
  });
});
