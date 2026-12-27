import { describe, it, expect } from 'vitest';
import { buildLanes, type MediaItemSchema } from '../lib/media-lanes';
import { insertIndexAt, planDrop } from '../lib/dnd-position';

/**
 * Каталог-UX A4 (спека D4): маппинг drop-позиций DnD в операции модели.
 * Та же полоса → reorder (вставка правее источника — поправка -1, элемент
 * сперва изымается); другая полоса → move (moveToLane дописывает в конец);
 * бессмысленное → noop.
 */

const SCHEMA: MediaItemSchema = {
  properties: {
    cover: { type: 'string', format: 'image', description: 'Обложка' },
    slider: { type: 'array', items: { format: 'image' }, maxItems: 3, description: 'Слайдер' },
    gallery: { type: 'array', items: { format: 'image' } },
  },
};
const LANES = buildLanes(SCHEMA);

describe('insertIndexAt', () => {
  it('до середины плитки — перед ней, после — за ней', () => {
    expect(insertIndexAt(2, false)).toBe(2);
    expect(insertIndexAt(2, true)).toBe(3);
  });
});

describe('planDrop: внутри полосы', () => {
  it('вставка левее источника — to без поправки', () => {
    expect(planDrop(LANES, { lane: 'slider', index: 2 }, 'slider', 0)).toEqual({
      kind: 'reorder',
      lane: 'slider',
      from: 2,
      to: 0,
    });
  });

  it('вставка правее источника — поправка -1 (элемент сперва изымается)', () => {
    expect(planDrop(LANES, { lane: 'slider', index: 0 }, 'slider', 3)).toEqual({
      kind: 'reorder',
      lane: 'slider',
      from: 0,
      to: 2,
    });
  });

  it('drop в собственную позицию (обе стороны плитки) — noop', () => {
    // Перед самим собой…
    expect(planDrop(LANES, { lane: 'slider', index: 1 }, 'slider', 1)).toEqual({ kind: 'noop' });
    // …и сразу после (insert = index + 1 → после изъятия то же место).
    expect(planDrop(LANES, { lane: 'slider', index: 1 }, 'slider', 2)).toEqual({ kind: 'noop' });
  });

  it('одиночная полоса сама в себя — noop (переставлять нечего)', () => {
    expect(planDrop(LANES, { lane: 'cover', index: 0 }, 'cover', 0)).toEqual({ kind: 'noop' });
  });
});

describe('planDrop: между полосами', () => {
  it('другая полоса — move (позиция вставки игнорируется, конец полосы)', () => {
    expect(planDrop(LANES, { lane: 'slider', index: 1 }, 'gallery', 0)).toEqual({
      kind: 'move',
      targetLane: 'gallery',
    });
  });

  it('в одиночную полосу — тоже move (инвариант вытеснения решает moveToLane)', () => {
    expect(planDrop(LANES, { lane: 'gallery', index: 0 }, 'cover', 0)).toEqual({
      kind: 'move',
      targetLane: 'cover',
    });
  });

  it('неизвестная целевая или исходная полоса — noop', () => {
    expect(planDrop(LANES, { lane: 'slider', index: 0 }, 'nope', 0)).toEqual({ kind: 'noop' });
    expect(planDrop(LANES, { lane: 'nope', index: 0 }, 'slider', 0)).toEqual({ kind: 'noop' });
  });
});
