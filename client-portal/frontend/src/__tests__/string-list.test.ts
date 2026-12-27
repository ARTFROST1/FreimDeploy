import { describe, it, expect } from 'vitest';
import { linesToItems, itemsToLines, itemsHint, withPerLineSuffix } from '../lib/string-list';

describe('linesToItems — пустая строка не пункт (CMS-F10)', () => {
  it('лишний перевод строки не создаёт пустой пункт', () => {
    expect(linesToItems('первый\n\nвторой')).toEqual(['первый', 'второй']);
  });

  it('строка из пробелов тоже не пункт', () => {
    expect(linesToItems('первый\n   \nвторой')).toEqual(['первый', 'второй']);
  });

  it('хвостовой перевод строки не добавляет пункт — на нём и ловились пустые строчки на сайте', () => {
    expect(linesToItems('первый\nвторой\n')).toEqual(['первый', 'второй']);
  });

  it('пустой текст — пустой список', () => {
    expect(linesToItems('')).toEqual([]);
    expect(linesToItems('\n\n')).toEqual([]);
  });

  it('пробелы ВНУТРИ пункта сохраняются как есть', () => {
    expect(linesToItems('  фраза с отступом  ')).toEqual(['  фраза с отступом  ']);
  });
});

describe('itemsToLines', () => {
  it('склеивает пункты по строке', () => {
    expect(itemsToLines(['а', 'б'])).toBe('а\nб');
  });

  it('не массив — пустой текст', () => {
    expect(itemsToLines(undefined)).toBe('');
    expect(itemsToLines('строка')).toBe('');
  });
});

describe('itemsHint — лимит виден до попытки сохранить', () => {
  it('диапазон', () => {
    expect(itemsHint(2, 1, 3)).toBe('2 пункта — можно от 1 до 3');
  });

  it('только потолок', () => {
    expect(itemsHint(5, undefined, 6)).toBe('5 пунктов — не больше 6');
  });

  it('только низ', () => {
    expect(itemsHint(1, 2, undefined)).toBe('1 пункт — нужно хотя бы 2');
  });

  it('ровно столько', () => {
    expect(itemsHint(4, 4, 4)).toBe('4 пункта — нужно ровно 4');
  });

  it('без лимитов подписи нет — лишняя строка под каждым полем только шумит', () => {
    expect(itemsHint(3)).toBeNull();
  });

  it('склонение числительных', () => {
    expect(itemsHint(1, undefined, 9)).toMatch(/^1 пункт /);
    expect(itemsHint(3, undefined, 9)).toMatch(/^3 пункта /);
    expect(itemsHint(11, undefined, 99)).toMatch(/^11 пунктов /);
    expect(itemsHint(21, undefined, 99)).toMatch(/^21 пункт /);
  });
});

/**
 * CMS-F22 (живой прогон 2026-08-31, §10.2): пояснение «(по строке на пункт)»
 * дописывалось к подписи безусловно, а часть подписей в схеме уже кончается
 * тем же — на экране выходило «Особенности (по строке) (по строке на пункт)».
 */
describe('withPerLineSuffix — пояснение не задваивается', () => {
  const SUF = ' (по строке на пункт)';

  it('подпись без пояснения его получает', () => {
    expect(withPerLineSuffix('Бренды/производители', SUF)).toBe(
      'Бренды/производители (по строке на пункт)',
    );
  });

  it('подпись, которая уже это сказала, второго пояснения не получает', () => {
    expect(withPerLineSuffix('Особенности (по строке)', SUF)).toBe('Особенности (по строке)');
  });

  it('формулировка может отличаться — сравниваем смысл, а не буквы', () => {
    expect(withPerLineSuffix('Пункты (по строке на пункт)', SUF)).toBe(
      'Пункты (по строке на пункт)',
    );
    expect(withPerLineSuffix('Список (ПО СТРОКЕ)', SUF)).toBe('Список (ПО СТРОКЕ)');
    expect(withPerLineSuffix('Список (по  строке)', SUF)).toBe('Список (по  строке)');
  });

  it('слова «строка» в другом смысле пояснение не отменяют', () => {
    expect(withPerLineSuffix('Бегущая строка', SUF)).toBe('Бегущая строка (по строке на пункт)');
  });
});
