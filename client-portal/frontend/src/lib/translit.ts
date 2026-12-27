/**
 * Транслитерация «русский → латиница» и slug — БРАУЗЕРНАЯ копия
 * `client-portal/src/lib/translit.ts`.
 *
 * ─── Почему копия, а не импорт ──────────────────────────────────────────────
 *
 * Серверный модуль живёт в другом пакете (`@fd/client-portal` против
 * `@fd/client-portal-frontend`), и втянуть его в браузерный бандл значит
 * подписаться на то, что он навсегда останется свободен от `node:`-импортов:
 * одна строчка `import { createHash } from 'node:crypto'` в нём — и сборка
 * фронта ломается, причём у того, кто правил сервер. Поэтому здесь копия, а
 * расхождение ловится ТЕСТОМ: `__tests__/translit-pin.test.ts` прогоняет обе
 * реализации по одному корпусу и требует побуквенного совпадения. Тот же
 * приём, которым `__tests__/pow.test.ts` пришпилен к серверному верификатору.
 *
 * ─── Зачем это фронту ───────────────────────────────────────────────────────
 *
 * Slug товара считает СЕРВЕР (entries-service при создании записи), а id новой
 * КАТЕГОРИИ выбирается в браузере — и до §5.3 предлагался машинный
 * (`categories-4`). Кандидат-транслит от имени («Фурнитура» → `furnitura`)
 * должен считаться там же, где клиент печатает имя.
 */

/** GOST-подобная таблица; ключи — строчные. Байт-в-байт как на сервере. */
const TRANSLIT_MAP: Record<string, string> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'yo',
  ж: 'zh',
  з: 'z',
  и: 'i',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'h',
  ц: 'ts',
  ч: 'ch',
  ш: 'sh',
  щ: 'sch',
  ъ: '',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
};

/** Строчные буквы, транслит кириллицы, любые прочие последовательности — в
 *  один дефис, обрезка по краям, максимум 64 символа. Пустая строка, если не
 *  осталось ничего. */
export function slugify(title: string): string {
  const lower = title.toLowerCase();

  let transliterated = '';
  for (const char of lower) {
    transliterated += TRANSLIT_MAP[char] ?? char;
  }

  const dashed = transliterated.replace(/[^a-z0-9]+/g, '-');
  const trimmed = dashed.replace(/^-+|-+$/g, '');
  const truncated = trimmed.slice(0, 64);
  return truncated.replace(/-+$/, '');
}

/** Slug, которого ещё нет в `existing`: `-2`, `-3`, … Пустой базис — `item`. */
export function uniqueSlug(title: string, existing: Set<string>): string {
  let baseSlug = slugify(title);
  if (!baseSlug) baseSlug = 'item';
  if (!existing.has(baseSlug)) return baseSlug;

  let counter = 2;
  for (;;) {
    const suffix = `-${counter}`;
    const trimmedBase = baseSlug.slice(0, 64 - suffix.length).replace(/-+$/, '');
    const candidate = trimmedBase + suffix;
    if (!existing.has(candidate)) return candidate;
    counter++;
  }
}
