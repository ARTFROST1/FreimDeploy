import { describe, it, expect } from 'vitest';
import { buildFormSections, isMediaField } from '../lib/form-sections';
import type { JsonSchemaDef } from '../api';

/**
 * Раскладка секций формы товара (каталог-UX A3, спека D3) — см. шапку
 * lib/form-sections.ts. Ключевые контракты: generic (незнакомая схема не
 * ломает форму), `draft` скрыт, «Медиа» — по формату, а не по имени.
 */

// Продуктовая схема astro-starter в миниатюре — тот же набор ключей.
const productProps: Record<string, JsonSchemaDef> = {
  title: { type: 'string' },
  category: { type: 'string', format: 'ref:categories' },
  shortDescription: { type: 'string' },
  image: { type: 'string', format: 'image' },
  slider: { type: 'array', items: { type: 'string', format: 'image' }, maxItems: 20 },
  gallery: { type: 'array', items: { type: 'string', format: 'image' }, maxItems: 30 },
  price: { type: 'string' },
  features: { type: 'array', items: { type: 'string' } },
  brands: { type: 'array', items: { type: 'string' } },
  specs: { type: 'array', items: { type: 'string' } },
  leadTime: { type: 'string' },
  isHit: { type: 'boolean' },
  isNew: { type: 'boolean' },
  priority: { type: 'number' },
  metaTitle: { type: 'string' },
  metaDescription: { type: 'string' },
  draft: { type: 'boolean' },
};

describe('buildFormSections', () => {
  it('раскладывает продуктовую схему по секциям спеки D3', () => {
    const s = buildFormSections(productProps);
    expect(s.main).toEqual(['title', 'category', 'shortDescription']);
    expect(s.media).toEqual(['image', 'slider', 'gallery']);
    expect(s.props).toEqual([
      'price',
      'features',
      'brands',
      'specs',
      'leadTime',
      'isHit',
      'isNew',
      'priority',
    ]);
    expect(s.seo).toEqual(['metaTitle', 'metaDescription']);
    expect(s.other).toEqual([]);
  });

  it('draft скрыт всегда — ни в одной секции', () => {
    const s = buildFormSections(productProps);
    const all = [...s.main, ...s.media, ...s.props, ...s.seo, ...s.other];
    expect(all).not.toContain('draft');
  });

  it('отсутствие известных ключей не ломает раскладку (усечённая схема)', () => {
    const s = buildFormSections({
      title: { type: 'string' },
      price: { type: 'string' },
    });
    expect(s.main).toEqual(['title']);
    expect(s.props).toEqual(['price']);
    expect(s.media).toEqual([]);
    expect(s.seo).toEqual([]);
    expect(s.other).toEqual([]);
  });

  it('неизвестные ключи уходят в «Прочее» в порядке схемы', () => {
    const s = buildFormSections({
      zeta: { type: 'string' },
      title: { type: 'string' },
      alpha: { type: 'number' },
    });
    expect(s.other).toEqual(['zeta', 'alpha']);
  });

  it('«Медиа» — по формату, не по имени: image-поле с чужим именем уходит в медиа', () => {
    const s = buildFormSections({
      price: { type: 'string', format: 'image' },
      cover: { type: 'string', format: 'image' },
      photos: { type: 'array', items: { type: 'string', format: 'image' } },
    });
    expect(s.media).toEqual(['price', 'cover', 'photos']);
    expect(s.props).toEqual([]);
    expect(s.other).toEqual([]);
  });

  it('пустая/отсутствующая схема — пустые секции, не исключение', () => {
    expect(buildFormSections(undefined)).toEqual({
      main: [],
      media: [],
      props: [],
      seo: [],
      other: [],
    });
    expect(buildFormSections({}).other).toEqual([]);
  });
});

describe('isMediaField', () => {
  it('обе image-ветки FieldInput — медиа, остальное нет', () => {
    expect(isMediaField({ type: 'string', format: 'image' })).toBe(true);
    expect(isMediaField({ type: 'array', items: { type: 'string', format: 'image' } })).toBe(true);
    expect(isMediaField({ type: 'string' })).toBe(false);
    expect(isMediaField({ type: 'array', items: { type: 'string' } })).toBe(false);
    // format:'image' на массиве БЕЗ items.format — не медиа (не рендерится
    // image-веткой FieldInput).
    expect(isMediaField({ type: 'array', format: 'image' })).toBe(false);
  });
});
