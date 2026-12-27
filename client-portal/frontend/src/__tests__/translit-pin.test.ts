import { describe, it, expect } from 'vitest';
import { slugify, uniqueSlug } from '../lib/translit';
import {
  slugify as serverSlugify,
  uniqueSlug as serverUniqueSlug,
} from '../../../src/lib/translit.js';

/**
 * Браузерная копия транслита (lib/translit.ts) существует, чтобы не тащить
 * серверный модуль в бандл фронта. Копия допустима ровно до тех пор, пока она
 * пришпилена к оригиналу: id категории, посчитанный в браузере, и slug товара,
 * посчитанный сервером, обязаны получаться по одним правилам — иначе один и
 * тот же «Стул венский» превращается в две разные строки в одном каталоге.
 *
 * Тот же приём, что в pow.test.ts: реализация фронта пришпилена к серверной.
 */
const CORPUS = [
  'Стул венский',
  'Фурнитура',
  'Ёлочные игрушки',
  'Диван «Уют» — 2 шт.',
  'ЩЁТКА для ЪЫЬ',
  'Table & Chairs',
  '  много   пробелов  ',
  'Юля/Яна',
  'Ъ',
  '---',
  '',
  'a'.repeat(80),
  'Очень длинное название категории для проверки обрезки по шестидесяти четырём символам',
];

describe('транслит фронта пришпилен к серверному', () => {
  it.each(CORPUS)('slugify(%j) совпадает с серверным', (input) => {
    expect(slugify(input)).toBe(serverSlugify(input));
  });

  it('uniqueSlug разрешает коллизии так же, как сервер', () => {
    for (const input of CORPUS) {
      const taken = new Set(['stul-venskiy', 'furnitura', 'item', 'item-2']);
      expect(uniqueSlug(input, new Set(taken))).toBe(serverUniqueSlug(input, new Set(taken)));
    }
  });

  it('и на длинном базисе с суффиксом (обрезка до 64 в обеих реализациях)', () => {
    const long = 'Стул'.repeat(30);
    const taken = new Set([slugify(long)]);
    expect(uniqueSlug(long, new Set(taken))).toBe(serverUniqueSlug(long, new Set(taken)));
  });
});
