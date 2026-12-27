import { describe, it, expect } from 'vitest';
import { buildLanes, type MediaItemSchema } from '../lib/media-lanes';
import { planUploads, MAX_UPLOAD_BYTES, type UploadCandidate } from '../lib/upload-queue';

/**
 * Каталог-UX A4 (спека D4): планирование пачечной загрузки. Правила типа и
 * размера — зеркало routes/upload.ts (5 МБ, png/jpeg/webp, пустой MIME
 * пропускается); capacity — честная симуляция через addUploads, т.е. те же
 * правила приземления: одиночная цель берёт первый файл (с вытеснением),
 * остаток спиллится в массив-полосы от целевой и дальше.
 */

const SCHEMA: MediaItemSchema = {
  properties: {
    title: { type: 'string' },
    cover: { type: 'string', format: 'image', description: 'Обложка' },
    slider: { type: 'array', items: { format: 'image' }, maxItems: 3, description: 'Слайдер' },
    gallery: { type: 'array', items: { format: 'image' }, maxItems: 2, description: 'Галерея' },
  },
};
const LANES = buildLanes(SCHEMA);

const file = (name: string, over: Partial<UploadCandidate> = {}): UploadCandidate => ({
  name,
  type: 'image/jpeg',
  size: 1024,
  ...over,
});

describe('planUploads: тип и размер (зеркало сервера)', () => {
  it('png/jpeg/webp проходят, svg и прочее — отказ type', () => {
    const files = [
      file('a.png', { type: 'image/png' }),
      file('b.svg', { type: 'image/svg+xml' }),
      file('c.webp', { type: 'image/webp' }),
      file('d.gif', { type: 'image/gif' }),
    ];
    const plan = planUploads(files, {}, LANES, 'slider');
    expect(plan.accepted).toEqual([0, 2]);
    expect(plan.refused).toEqual([
      { index: 1, name: 'b.svg', reason: 'type' },
      { index: 3, name: 'd.gif', reason: 'type' },
    ]);
  });

  it('пустой MIME пропускается — сервер дорешает по magic-bytes', () => {
    const plan = planUploads([file('x.png', { type: '' })], {}, LANES, 'slider');
    expect(plan.accepted).toEqual([0]);
    expect(plan.refused).toEqual([]);
  });

  it('ровно 5 МБ проходит, больше — отказ size', () => {
    const files = [
      file('ok.jpg', { size: MAX_UPLOAD_BYTES }),
      file('big.jpg', { size: MAX_UPLOAD_BYTES + 1 }),
    ];
    const plan = planUploads(files, {}, LANES, 'slider');
    expect(plan.accepted).toEqual([0]);
    expect(plan.refused).toEqual([{ index: 1, name: 'big.jpg', reason: 'size' }]);
  });
});

describe('planUploads: capacity (симуляция addUploads)', () => {
  it('в свободную массив-полосу лезет всё до лимита, хвост спиллится дальше', () => {
    // slider (3) пуст, gallery (2) пуста: 6 файлов → 3 + 2, шестой — отказ.
    const files = [1, 2, 3, 4, 5, 6].map((i) => file(`f${i}.jpg`));
    const plan = planUploads(files, {}, LANES, 'slider');
    expect(plan.accepted).toEqual([0, 1, 2, 3, 4]);
    expect(plan.refused).toEqual([{ index: 5, name: 'f6.jpg', reason: 'capacity' }]);
  });

  it('спилл не возвращается назад: цель gallery — slider не участвует', () => {
    const files = [1, 2, 3].map((i) => file(`f${i}.jpg`));
    const plan = planUploads(files, {}, LANES, 'gallery');
    expect(plan.accepted).toEqual([0, 1]);
    expect(plan.refused).toEqual([{ index: 2, name: 'f3.jpg', reason: 'capacity' }]);
  });

  it('одиночная цель: первый файл вытесняет старую обложку, остальные спиллятся', () => {
    const fm = { cover: 'old.jpg', slider: ['s1.jpg'] };
    const files = [1, 2, 3].map((i) => file(`f${i}.jpg`));
    const plan = planUploads(files, fm, LANES, 'cover');
    // f1 → cover (old → slider: 2/3), f2 → slider (3/3), f3 → gallery (1/2).
    expect(plan.accepted).toEqual([0, 1, 2]);
    expect(plan.refused).toEqual([]);
  });

  it('одиночная цель без места под вытеснение: отказ первого, остальные по местам', () => {
    const fm = {
      cover: 'old.jpg',
      slider: ['s1', 's2', 's3'],
      gallery: ['g1', 'g2'],
    };
    const plan = planUploads([file('new.jpg')], fm, LANES, 'cover');
    expect(plan.accepted).toEqual([]);
    expect(plan.refused).toEqual([{ index: 0, name: 'new.jpg', reason: 'capacity' }]);
  });

  it('невалидные по типу не занимают слоты валидных', () => {
    // gallery: 2 слота. Первый файл — svg (отказ типа), следующие два
    // валидных должны занять ОБА слота, а не один.
    const files = [file('bad.svg', { type: 'image/svg+xml' }), file('a.jpg'), file('b.jpg')];
    const plan = planUploads(files, {}, LANES, 'gallery');
    expect(plan.accepted).toEqual([1, 2]);
    expect(plan.refused).toEqual([{ index: 0, name: 'bad.svg', reason: 'type' }]);
  });

  it('неизвестная целевая полоса — все валидные в отказ capacity', () => {
    const plan = planUploads([file('a.jpg')], {}, LANES, 'nope');
    expect(plan.accepted).toEqual([]);
    expect(plan.refused).toEqual([{ index: 0, name: 'a.jpg', reason: 'capacity' }]);
  });

  it('отказы отсортированы по порядку исходной пачки', () => {
    const files = [
      file('a.jpg'), // capacity-отказ (см. ниже)
      file('big.jpg', { size: MAX_UPLOAD_BYTES + 1 }), // size
    ];
    const fm = { slider: ['s1', 's2', 's3'], gallery: ['g1', 'g2'] };
    const plan = planUploads(files, fm, LANES, 'slider');
    expect(plan.refused.map((r) => r.index)).toEqual([0, 1]);
    expect(plan.refused.map((r) => r.reason)).toEqual(['capacity', 'size']);
  });
});
