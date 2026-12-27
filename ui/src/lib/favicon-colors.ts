/**
 * Палитра из фавиконки — для мягкого градиента в превью карточки проекта
 * (`ProductionPreview`), вместо ровной серой заливки.
 *
 * Цвета берём В БРАУЗЕРЕ, а не на сервере: иконка уже декодирована тегом
 * `<img>`, отдаётся с нашего origin (значит canvas не «отравлен» и
 * `getImageData` работает), и это избавляет от декодера ICO/PNG/SVG на
 * сервере — новой зависимости, которой правила репозитория не обрадуются.
 *
 * Функция ниже чистая: на входе RGBA-массив, на выходе два hex-цвета.
 * Всё браузерное (canvas) живёт в вызывающем компоненте — так это
 * тестируется без DOM.
 */

export interface FaviconPalette {
  /** Доминирующий цвет — начало градиента. */
  from: string;
  /** Второй по весу заметно отличающийся цвет; равен `from`, если его нет. */
  to: string;
}

/** Достаточно прозрачный, чтобы не считаться цветом иконки. */
const MIN_ALPHA = 128;
/** Шаг квантования: 32 уровня на канал — 8 корзин. */
const BUCKET = 32;

interface Bucket {
  key: number;
  r: number;
  g: number;
  b: number;
  count: number;
}

function toHex(r: number, g: number, b: number): string {
  const h = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

/** Насколько цвет «никакой»: белое, чёрное и почти-серое красят плохо. */
function isNeutral(r: number, g: number, b: number): boolean {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max < 28) return true; // почти чёрное
  if (min > 232) return true; // почти белое
  return max - min < 18; // серое: каналы почти равны
}

/** Евклидово расстояние в RGB — грубо, но для «похожи ли» достаточно. */
function distance(a: Bucket, b: Bucket): number {
  return Math.sqrt((a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2);
}

function collect(rgba: Uint8ClampedArray, skipNeutral: boolean): Bucket[] {
  const buckets = new Map<number, Bucket>();

  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const a = rgba[i + 3]!;
    if (a < MIN_ALPHA) continue;

    const r = rgba[i]!;
    const g = rgba[i + 1]!;
    const b = rgba[i + 2]!;
    if (skipNeutral && isNeutral(r, g, b)) continue;

    const key =
      (Math.floor(r / BUCKET) << 10) | (Math.floor(g / BUCKET) << 5) | Math.floor(b / BUCKET);

    const hit = buckets.get(key);
    if (hit) {
      hit.r += r;
      hit.g += g;
      hit.b += b;
      hit.count += 1;
    } else {
      buckets.set(key, { key, r, g, b, count: 1 });
    }
  }

  return [...buckets.values()]
    .map((x) => ({ ...x, r: x.r / x.count, g: x.g / x.count, b: x.b / x.count }))
    .sort((a, b) => b.count - a.count);
}

/**
 * Два цвета для градиента или `null`, если иконка пустая/полностью
 * прозрачная.
 *
 * Порядок такой: сначала пробуем без нейтральных — иначе у всех иконок с
 * белым фоном градиент выйдет одинаково серым. Если после отбраковки не
 * осталось ничего (иконка честно чёрно-белая), берём как есть.
 */
export function extractPalette(rgba: Uint8ClampedArray): FaviconPalette | null {
  let buckets = collect(rgba, true);
  if (buckets.length === 0) buckets = collect(rgba, false);
  if (buckets.length === 0) return null;

  const first = buckets[0]!;
  // Второй конец должен ЗАМЕТНО отличаться: градиент между двумя оттенками
  // одного красного человек не отличит от заливки.
  const second = buckets.slice(1).find((b) => distance(first, b) > 60);

  return {
    from: toHex(first.r, first.g, first.b),
    to: second ? toHex(second.r, second.g, second.b) : toHex(first.r, first.g, first.b),
  };
}
