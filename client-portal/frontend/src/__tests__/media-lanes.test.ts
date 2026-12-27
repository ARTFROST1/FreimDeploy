import { describe, it, expect } from 'vitest';
import {
  buildLanes,
  lanesValue,
  moveToLane,
  reorderInLane,
  removeItems,
  addUploads,
  type MediaItemSchema,
} from '../lib/media-lanes';
import type { JsonSchemaDef } from '../api';

/**
 * Каталог-UX A1 (спека D4): чистая модель медиа-полос. Значения — непрозрачные
 * строки (ключи реестра / fd-upload://), модуль их не интерпретирует. Все
 * операции возвращают frontmatter-ПАТЧ (только изменившиеся поля): одиночная
 * полоса кодируется строкой ('' — пусто), массив-полоса — массивом строк.
 * Инвариант одиночной полосы принудительный: новое значение вытесняет старое
 * в первую массив-полосу со свободным местом (паттерн setLayer сортировщика
 * Les-Mubles); не влезающее в capacity — не переносится (rejected).
 */

const SCHEMA: MediaItemSchema = {
  properties: {
    title: { type: 'string' },
    cover: { type: 'string', format: 'image', description: 'Обложка' },
    slider: { type: 'array', items: { format: 'image' }, maxItems: 3, description: 'Слайдер' },
    gallery: { type: 'array', items: { format: 'image' } }, // без maxItems → Infinity
    tags: { type: 'array', items: { type: 'string' } }, // не image — не полоса
  },
};

const LANES = buildLanes(SCHEMA);

describe('buildLanes', () => {
  it('полоса на каждое image-поле, в порядке объявления схемы', () => {
    expect(LANES).toEqual([
      { key: 'cover', label: 'Обложка', capacity: 1, kind: 'single' },
      { key: 'slider', label: 'Слайдер', capacity: 3, kind: 'array' },
      { key: 'gallery', label: 'gallery', capacity: Infinity, kind: 'array' },
    ]);
  });

  it('дрейф-гвард: настоящий JsonSchemaDef из api.ts присваивается в MediaItemSchema', () => {
    const schema: JsonSchemaDef = {
      type: 'object',
      properties: {
        cover: { type: 'string', format: 'image' },
        gallery: { type: 'array', items: { type: 'string', format: 'image' } },
      },
    };
    expect(buildLanes(schema).map((l) => l.key)).toEqual(['cover', 'gallery']);
  });

  it('схема без properties или без image-полей — пусто', () => {
    expect(buildLanes({})).toEqual([]);
    expect(buildLanes({ properties: { a: { type: 'string' } } })).toEqual([]);
  });
});

describe('lanesValue', () => {
  it('одиночное поле → [] или [значение]; массив фильтрует пустые строки и не-строки', () => {
    const fm = {
      cover: 'img/c.webp',
      slider: ['img/1.webp', '', 42, 'img/2.webp'],
      gallery: undefined,
    };
    expect(lanesValue(fm, LANES)).toEqual({
      cover: ['img/c.webp'],
      slider: ['img/1.webp', 'img/2.webp'],
      gallery: [],
    });
  });

  it('пустая строка и отсутствующее поле в одиночной полосе — []', () => {
    expect(lanesValue({ cover: '' }, LANES).cover).toEqual([]);
    expect(lanesValue({}, LANES).cover).toEqual([]);
  });
});

describe('moveToLane', () => {
  it('перенос из галереи в слайдер', () => {
    const fm = { cover: 'c', slider: ['s1'], gallery: ['g1', 'g2'] };
    const r = moveToLane(fm, LANES, [{ lane: 'gallery', index: 0 }], 'slider');
    expect(r.rejected).toBe(0);
    expect(r.patch).toEqual({ slider: ['s1', 'g1'], gallery: ['g2'] });
  });

  it('вытеснение обложки: новое значение занимает cover, старое уходит в первую массив-полосу со свободным местом', () => {
    const fm = { cover: 'old-cover', slider: ['s1'], gallery: ['g1'] };
    const r = moveToLane(fm, LANES, [{ lane: 'gallery', index: 0 }], 'cover');
    expect(r.rejected).toBe(0);
    expect(r.patch).toEqual({ cover: 'g1', slider: ['s1', 'old-cover'], gallery: [] });
  });

  it('вытеснение при полном слайдере — старая обложка едет в галерею', () => {
    const fm = { cover: 'old', slider: ['s1', 's2', 's3'], gallery: ['g1'] };
    const r = moveToLane(fm, LANES, [{ lane: 'gallery', index: 0 }], 'cover');
    expect(r.rejected).toBe(0);
    expect(r.patch).toEqual({ cover: 'g1', gallery: ['old'] });
  });

  it('перенос в пустую обложку — без вытеснения', () => {
    const fm = { cover: '', slider: ['s1'], gallery: [] };
    const r = moveToLane(fm, LANES, [{ lane: 'slider', index: 0 }], 'cover');
    expect(r.rejected).toBe(0);
    expect(r.patch).toEqual({ cover: 's1', slider: [] });
  });

  it('capacity-отказ: в слайдер (3) с 2 занятыми влезает один из двух — второй остаётся на месте', () => {
    const fm = { cover: '', slider: ['s1', 's2'], gallery: ['g1', 'g2'] };
    const r = moveToLane(
      fm,
      LANES,
      [
        { lane: 'gallery', index: 0 },
        { lane: 'gallery', index: 1 },
      ],
      'slider',
    );
    expect(r.rejected).toBe(1);
    expect(r.patch).toEqual({ slider: ['s1', 's2', 'g1'], gallery: ['g2'] });
  });

  it('несколько выделенных в одиночную полосу — первый занимает, остальные rejected', () => {
    const fm = { cover: '', slider: [], gallery: ['g1', 'g2', 'g3'] };
    const r = moveToLane(
      fm,
      LANES,
      [
        { lane: 'gallery', index: 0 },
        { lane: 'gallery', index: 2 },
      ],
      'cover',
    );
    expect(r.rejected).toBe(1);
    expect(r.patch).toEqual({ cover: 'g1', gallery: ['g2', 'g3'] });
  });

  it('элемент уже в целевой полосе — no-op, не rejected', () => {
    const fm = { cover: '', slider: ['s1'], gallery: [] };
    const r = moveToLane(fm, LANES, [{ lane: 'slider', index: 0 }], 'slider');
    expect(r.rejected).toBe(0);
    expect(r.patch).toEqual({});
  });

  it('битые ссылки (нет такой полосы / индекса) игнорируются', () => {
    const fm = { cover: '', slider: ['s1'], gallery: [] };
    const r = moveToLane(
      fm,
      LANES,
      [
        { lane: 'nope', index: 0 },
        { lane: 'slider', index: 9 },
      ],
      'gallery',
    );
    expect(r.rejected).toBe(0);
    expect(r.patch).toEqual({});
  });
});

describe('reorderInLane', () => {
  const fm = { cover: 'c', slider: ['a', 'b', 'x'], gallery: [] };

  it('перестановка внутри полосы', () => {
    expect(reorderInLane(fm, LANES, 'slider', 0, 2)).toEqual({ slider: ['b', 'x', 'a'] });
    expect(reorderInLane(fm, LANES, 'slider', 2, 0)).toEqual({ slider: ['x', 'a', 'b'] });
  });

  it('края: from === to и выход to за границы (клампится)', () => {
    expect(reorderInLane(fm, LANES, 'slider', 1, 1)).toEqual({});
    expect(reorderInLane(fm, LANES, 'slider', 0, 99)).toEqual({ slider: ['b', 'x', 'a'] });
    expect(reorderInLane(fm, LANES, 'slider', 2, -5)).toEqual({ slider: ['x', 'a', 'b'] });
  });

  it('невалидный from, одиночная или неизвестная полоса — no-op', () => {
    expect(reorderInLane(fm, LANES, 'slider', 9, 0)).toEqual({});
    expect(reorderInLane(fm, LANES, 'slider', -1, 0)).toEqual({});
    expect(reorderInLane(fm, LANES, 'cover', 0, 0)).toEqual({});
    expect(reorderInLane(fm, LANES, 'nope', 0, 1)).toEqual({});
  });
});

describe('removeItems', () => {
  it('удаление из одиночной полосы — поле становится пустой строкой', () => {
    const fm = { cover: 'c', slider: ['s1'], gallery: [] };
    expect(removeItems(fm, LANES, [{ lane: 'cover', index: 0 }])).toEqual({ cover: '' });
  });

  it('пачечное удаление из массива — индексы не съезжают', () => {
    const fm = { cover: '', slider: ['a', 'b', 'x'], gallery: ['g1'] };
    expect(
      removeItems(fm, LANES, [
        { lane: 'slider', index: 0 },
        { lane: 'slider', index: 2 },
        { lane: 'gallery', index: 0 },
      ]),
    ).toEqual({ slider: ['b'], gallery: [] });
  });

  it('битые ссылки — no-op', () => {
    const fm = { cover: '', slider: ['a'], gallery: [] };
    expect(removeItems(fm, LANES, [{ lane: 'slider', index: 5 }])).toEqual({});
    expect(removeItems(fm, LANES, [{ lane: 'nope', index: 0 }])).toEqual({});
  });
});

describe('addUploads', () => {
  it('приземление в выбранную полосу до лимита, остаток — в следующую массив-полосу', () => {
    const fm = { cover: '', slider: ['s1', 's2'], gallery: [] };
    const r = addUploads(fm, LANES, 'slider', ['u1', 'u2', 'u3']);
    expect(r.rejected).toBe(0);
    expect(r.patch).toEqual({ slider: ['s1', 's2', 'u1'], gallery: ['u2', 'u3'] });
  });

  it('add в полную полосу без последующих полос с местом — всё rejected', () => {
    const schema: MediaItemSchema = {
      properties: {
        slider: { type: 'array', items: { format: 'image' }, maxItems: 2 },
      },
    };
    const lanes = buildLanes(schema);
    const r = addUploads({ slider: ['a', 'b'] }, lanes, 'slider', ['u1', 'u2']);
    expect(r.rejected).toBe(2);
    expect(r.patch).toEqual({});
  });

  it('остаток не возвращается в предыдущие полосы — только в следующие за целевой', () => {
    const schema: MediaItemSchema = {
      properties: {
        gallery: { type: 'array', items: { format: 'image' } },
        slider: { type: 'array', items: { format: 'image' }, maxItems: 1 },
      },
    };
    const lanes = buildLanes(schema);
    const r = addUploads({ gallery: [], slider: ['s1'] }, lanes, 'slider', ['u1']);
    expect(r.rejected).toBe(1);
    expect(r.patch).toEqual({});
  });

  it('загрузка в занятую обложку: первый файл вытесняет старое, остальные — в массив-полосы', () => {
    const fm = { cover: 'old', slider: [], gallery: [] };
    const r = addUploads(fm, LANES, 'cover', ['u1', 'u2']);
    expect(r.rejected).toBe(0);
    expect(r.patch).toEqual({ cover: 'u1', slider: ['old', 'u2'] });
  });

  it('пустой список путей и неизвестная полоса — no-op', () => {
    const fm = { cover: '', slider: [], gallery: [] };
    expect(addUploads(fm, LANES, 'slider', [])).toEqual({ patch: {}, rejected: 0 });
    expect(addUploads(fm, LANES, 'nope', ['u1'])).toEqual({ patch: {}, rejected: 1 });
  });
});
