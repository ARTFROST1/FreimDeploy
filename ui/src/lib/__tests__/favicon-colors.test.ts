import { describe, it, expect } from 'vitest';
import { extractPalette } from '../favicon-colors';

/**
 * Палитра для градиента под фавиконкой в карточке проекта.
 * Функция чистая — на вход RGBA-пиксели, поэтому тестируется без canvas
 * (CI-ловушка: фронт-тесты не тянут .tsx и браузерное окружение).
 */

/** Собрать RGBA-массив из списка [r,g,b,a], повторённых count раз. */
function pixels(
  ...groups: { rgba: [number, number, number, number]; count: number }[]
): Uint8ClampedArray {
  const out: number[] = [];
  for (const { rgba, count } of groups) {
    for (let i = 0; i < count; i++) out.push(...rgba);
  }
  return new Uint8ClampedArray(out);
}

const RED: [number, number, number, number] = [220, 40, 40, 255];
const BLUE: [number, number, number, number] = [40, 80, 220, 255];
const WHITE: [number, number, number, number] = [255, 255, 255, 255];
const BLACK: [number, number, number, number] = [0, 0, 0, 255];
const TRANSPARENT: [number, number, number, number] = [220, 40, 40, 0];

describe('extractPalette', () => {
  it('null, когда пикселей нет', () => {
    expect(extractPalette(new Uint8ClampedArray([]))).toBeNull();
  });

  it('берёт единственный цвет и для from, и для to', () => {
    const p = extractPalette(pixels({ rgba: RED, count: 50 }));
    expect(p).not.toBeNull();
    expect(p!.from).toMatch(/^#[0-9a-f]{6}$/);
    expect(p!.from).toBe(p!.to);
  });

  it('два разных цвета дают два разных конца градиента', () => {
    const p = extractPalette(pixels({ rgba: RED, count: 60 }, { rgba: BLUE, count: 40 }));
    expect(p).not.toBeNull();
    expect(p!.from).not.toBe(p!.to);
  });

  it('самый частый цвет становится from', () => {
    const p = extractPalette(pixels({ rgba: BLUE, count: 90 }, { rgba: RED, count: 10 }));
    // BLUE доминирует → он первым.
    expect(p!.from).toBe('#2850dc');
  });

  it('игнорирует прозрачные пиксели — у иконок это весь фон', () => {
    const p = extractPalette(pixels({ rgba: TRANSPARENT, count: 500 }, { rgba: BLUE, count: 20 }));
    expect(p).not.toBeNull();
    expect(p!.from).toBe('#2850dc');
  });

  it('null, когда всё прозрачное: градиент строить не из чего', () => {
    expect(extractPalette(pixels({ rgba: TRANSPARENT, count: 100 }))).toBeNull();
  });

  it('отбрасывает белое и чёрное — иначе градиент выйдет серым у всех', () => {
    const p = extractPalette(
      pixels({ rgba: WHITE, count: 400 }, { rgba: BLACK, count: 300 }, { rgba: RED, count: 20 }),
    );
    expect(p).not.toBeNull();
    expect(p!.from).toBe('#dc2828');
  });

  it('чисто чёрно-белая иконка всё же даёт палитру, а не null', () => {
    const p = extractPalette(pixels({ rgba: WHITE, count: 100 }, { rgba: BLACK, count: 100 }));
    expect(p).not.toBeNull();
  });

  it('близкие оттенки схлопываются в один — градиент из двух почти одинаковых бессмыслен', () => {
    const p = extractPalette(
      pixels(
        { rgba: [220, 40, 40, 255], count: 50 },
        { rgba: [222, 42, 38, 255], count: 45 },
        { rgba: BLUE, count: 30 },
      ),
    );
    // Два красных — один оттенок; второй конец обязан быть синим.
    expect(p!.to).toBe('#2850dc');
  });

  it('возвращает нижний регистр hex', () => {
    const p = extractPalette(pixels({ rgba: RED, count: 10 }));
    expect(p!.from).toBe(p!.from.toLowerCase());
  });
});
