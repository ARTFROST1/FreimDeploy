/**
 * ============================================================================
 *  ЛОКАЛИ САЙТА — типы, адреса, определение текущей.
 * ----------------------------------------------------------------------------
 *  Русский — язык по умолчанию и живёт на корне (`/`), английский — под
 *  префиксом (`/en/`). Каркас рассчитан на третью локаль без переписывания:
 *  добавить код в `LOCALES`, завести словарь и перевод контента — всё
 *  остальное (hreflang, переключатель, sitemap, тесты паритета) подхватит само.
 *
 *  ГРАНИЦА ДВУХ ИСТОЧНИКОВ. Русские тексты живут в коллекциях контента
 *  (`src/content/**`) — их правит CMS-портал, и они размечены `data-cms`.
 *  Английские живут в коде (`src/i18n/content.en.ts`): это НАШ перевод нашего
 *  же продукта, портал его не редактирует, а вторая копия коллекций удвоила бы
 *  `content.schema.json` и заставила бы портал показывать поля, которых никто
 *  не заполняет. Формы данных при этом одинаковые — их сверяет одна и та же
 *  zod-схема, а паритет стережёт `src/i18n/__tests__/parity.test.ts`.
 * ============================================================================
 */

export const LOCALES = ['ru', 'en'] as const;
export type Locale = (typeof LOCALES)[number];

/** Язык по умолчанию: живёт на корне сайта, без префикса в адресе. */
export const DEFAULT_LOCALE: Locale = 'ru';

/** Код для `<html lang>` и `og:locale`. */
export const HTML_LANG: Record<Locale, string> = { ru: 'ru', en: 'en' };
export const OG_LOCALE: Record<Locale, string> = { ru: 'ru_RU', en: 'en_US' };

/** Подпись переключателя. Название языка — на нём самом, как принято. */
export const LOCALE_LABEL: Record<Locale, string> = { ru: 'Рус', en: 'Eng' };

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

/**
 * Текущая локаль страницы. `Astro.currentLocale` заполняет сам Astro по
 * адресу (нужен блок `i18n` в astro.config.mjs); неизвестное значение
 * деградирует в язык по умолчанию, а не роняет сборку — на статическом сайте
 * такой адрес попросту не сгенерируется.
 */
export function localeFrom(current: string | undefined): Locale {
  return isLocale(current) ? current : DEFAULT_LOCALE;
}

/**
 * Путь страницы в нужной локали. `/` → `/en/`, `/#install` → `/en/#install`.
 * Возвращает путь ОТ КОРНЯ САЙТА — базовый путь навешивает `url()`, иначе
 * префикс базы задвоится.
 */
export function localePath(locale: Locale, path = '/'): string {
  const clean = path.startsWith('/') ? path : `/${path}`;
  if (locale === DEFAULT_LOCALE) return clean;
  return `/${locale}${clean}`;
}

/**
 * Обратная операция: путь → локаль и путь без префикса. Нужна переключателю
 * языка, чтобы со страницы `/en/` вести на её русскую пару, а не на главную.
 */
export function splitLocale(pathname: string): { locale: Locale; rest: string } {
  for (const locale of LOCALES) {
    if (locale === DEFAULT_LOCALE) continue;
    if (pathname === `/${locale}` || pathname.startsWith(`/${locale}/`)) {
      return { locale, rest: pathname.slice(locale.length + 1) || '/' };
    }
  }
  return { locale: DEFAULT_LOCALE, rest: pathname || '/' };
}
