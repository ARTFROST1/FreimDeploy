/**
 * ============================================================================
 *  ПОРЯДОК ЭЛЕМЕНТОВ КОЛЛЕКЦИИ — восстановление авторского.
 * ----------------------------------------------------------------------------
 *  `getCollection()` отдаёт элементы отсортированными по `id` (алфавит), а не
 *  в порядке JSON-файла. Для стартера это было незаметно: три преимущества и
 *  четыре отзыва в любом порядке читаются одинаково. На лендинге порядок несёт
 *  смысл — четырнадцать возможностей идут группами, семь этапов деплоя идут
 *  конвейером, восемь строк таблицы сравнения идут от главного к частному, —
 *  и алфавит их молча перемешивает.
 *
 *  Хуже того: в решётке возможностей широкие ячейки привязаны к ПОЗИЦИЯМ в
 *  файле, поэтому пересортировка ломала не только смысл, но и геометрию —
 *  в сетке появлялись дыры.
 *
 *  Доккоммент `content.config.ts` обещает «ORDER IS FILE ORDER» — обещание
 *  верно для загрузчика `file()`, но теряется на выходе `getCollection()`.
 *  Здесь оно восстанавливается.
 *
 *  Использование:
 *      const FEATURES = inFileOrder('features', await getCollection('features'));
 * ============================================================================
 */

/** Все JSON-контенты главной, чтобы снять с них порядок id без ручных импортов
 *  в каждом компоненте. `eager` — карты нужны на этапе сборки. */
const FILES = import.meta.glob<{ default: unknown }>('../content/home/*.json', {
  eager: true,
});

/** id → индекс в файле. Пусто для синглтонов (там объект, а не массив). */
const ORDER: Record<string, Map<string, number>> = {};

for (const [path, mod] of Object.entries(FILES)) {
  const name = path.split('/').pop()!.replace(/\.json$/, '');
  const raw = (mod as { default: unknown }).default;
  if (!Array.isArray(raw)) continue;
  ORDER[name] = new Map(
    (raw as Array<{ id?: string }>).flatMap((item, i) => (item?.id ? [[item.id, i] as const] : [])),
  );
}

/**
 * Возвращает элементы коллекции в том порядке, в каком они лежат в JSON.
 *
 * Данные по-прежнему приходят из `getCollection()` — то есть провалидированные
 * схемой; отсюда берётся только порядок. Элемент, которого в карте нет
 * (коллекция лежит не в `content/home/`), уезжает в конец, а не молча в начало:
 * так пропажу видно, а не списывается на «так и было».
 */
export function inFileOrder<T extends { id: string }>(
  collection: string,
  entries: Array<{ id: string; data: T }>,
): T[] {
  const order = ORDER[collection];
  if (!order) return entries.map((e) => e.data);
  const at = (id: string) => order.get(id) ?? Number.MAX_SAFE_INTEGER;
  return [...entries].sort((a, b) => at(a.id) - at(b.id)).map((e) => e.data);
}

/** Сырая карта порядка — нужна там, где важен индекс элемента, а не только
 *  их последовательность (широкие ячейки решётки возможностей). */
export function fileOrderOf(collection: string): ReadonlyMap<string, number> {
  return ORDER[collection] ?? new Map();
}
