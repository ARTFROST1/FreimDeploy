/**
 * ============================================================================
 *  SITE CONFIG — single source of truth for the brand & business.
 * ----------------------------------------------------------------------------
 *  Editing this file rebrands the whole site: header, footer, meta tags,
 *  JSON-LD structured data, contact links. No component hard-codes business
 *  data — everything reads from here.
 *
 *  ⚠️  FIRST STEPS for a new project:
 *    1. Change `url` here AND `SITE_URL` in astro.config.mjs (must match).
 *    2. Fill in name / legalName / contact / social / geo.
 *    3. Update the accent color in src/styles/global.css (@theme).
 *    4. Replace SEO copy in src/config/seo.ts.
 * ============================================================================
 */

export const SITE = {
  /** Канонический адрес без завершающего слэша. Обязан совпадать с
   *  `site` + `base` в astro.config.mjs. Сейчас — GitHub Pages проектного
   *  репозитория, поэтому в адресе есть подпуть. Появится свой домен —
   *  меняются эти три значения и `base` становится '/'. */
  url: 'https://artfrost1.github.io/FreimDeploy',

  /** Имя бренда. ⚠️ Продукт называется Freim Deploy; на диске и в API он
   *  навсегда остаётся frostdeploy — переименование доехало только до того,
   *  что читает человек (см. AGENTS.md монорепы). */
  name: 'Freim Deploy',
  shortName: 'Freim',
  /** TODO(владелец): юрлицо для подвала и Organization-схемы. */
  legalName: 'Freim Deploy',

  tagline: 'Все сайты клиентов в одной панели. Без Docker.',
  description:
    'Self-hosted платформа деплоя на ваш VPS: сборка из GitHub, автоматический HTTPS, откат в один клик и CMS-портал для клиента. Без Docker, от 1 ГБ RAM.',

  /** ISO language of the content. Drives <html lang> and og:locale. */
  lang: 'ru',
  locale: 'ru_RU',

  /** Продукт, а не локальный бизнес: ни адреса, ни часов работы, ни гео.
   *  LocalBusiness здесь дал бы заведомо ложные структурные данные. */
  schemaType: 'Organization',

  priceRange: '',

  /** Типовой срок изготовления/поставки в днях — ВЕРХНЯЯ граница того, что
   *  обещано на карточках товара. Читают товарные фиды: у Google
   *  `availability: preorder` требует `availability_date`, и дата обязана быть
   *  реальной оценкой готовности, а не заглушкой (см. src/config/feeds.ts).
   *  Для магазина со склада поставьте `FEEDS.madeToOrder: false` — тогда это
   *  число не используется. */
  productionLeadDays: 30,

  /** TODO(владелец): публичный контакт лендинга. Личную почту сюда не
   *  подставляю намеренно — это решение владельца, а не умолчание. */
  contact: {
    phone: '',
    phoneRaw: '',
    email: '',
  },

  /** Working hours: `display` — human string for UI (header/footer/contacts);
   *  `schema` — schema.org format ("Mo-Fr 09:00-18:00, Sa 09:00-15:00") used
   *  by LocalBusiness openingHours. Both empty → hidden/omitted everywhere. */
  workingHours: {
    display: '',
    schema: '',
  },

  /** Пусто осознанно: у платформы нет шоурума. Пустые поля скрывают адрес
   *  в подвале и не попадают в структурные данные. */
  address: {
    country: 'RU',
    region: '',
    locality: '',
    street: '',
    postalCode: '',
    full: '',
  },

  geo: {
    lat: 0,
    lng: 0,
  },

  /** Social & messenger links. Empty string = hidden everywhere.
   *  Полный набор поддерживаемых иконок — config/socialIcons.ts; сеть,
   *  которой в этом списке нет, туда добавляют вместе с новым ключом здесь. */
  social: {
    telegram: 'https://t.me/ArtFrost',
    whatsapp: '',
    max: '',
    vk: '',
    instagram: 'https://www.instagram.com/art_frostt',
    youtube: 'https://www.youtube.com/@artfrostt',
    rutube: '',
    linkedin: 'https://www.linkedin.com/in/artemiy-morozov-79015b3b4',
    x: 'https://x.com/artfrostt',
  },

  /**
   * Обложка ссылки по умолчанию — для страниц без своей (правовые,
   * документация). 1200×630, собирается `scripts/build-og.mjs` из того же
   * контента, что и страница. Фирменная карточка главной — в `SEO.home`.
   */
  ogImage: '/og/og-default.jpg',

  /**
   * Растровый логотип для структурированных данных (Organization,
   * publisher у статей). Требования Google: ≥112×112 и ОБЯЗАТЕЛЬНО с фоном —
   * под альфу парсеры подкладывают что угодно. Здесь это знак на чёрной
   * плите, 512×512, собранный `npm run build:icons`.
   *
   * Схема ссылалась на этот путь и раньше, но файла в проекте не было
   * НИКОГДА. Видно такое только в валидаторе разметки: страница собирается,
   * JSON-LD валиден, логотип 404.
   */
  logo: '/logo.png',

  /** Публичный репозиторий: ссылка в шапке, подвале и блоке установки. */
  repo: 'https://github.com/ARTFROST1/FreimDeploy',

  /**
   * Порог, начиная с которого сайт показывает счётчик звёзд репозитория.
   * Ниже порога бейджа просто нет: «★ 3» работает против страницы активнее,
   * чем его отсутствие. Цифра снимается на сборке
   * (`scripts/fetch-github-stats.mjs`), решение о показе — `lib/github-stats.ts`.
   */
  starsMin: 25,
} as const;

/** Absolute URL helper — always trailing-slashed, single source for canonicals. */
export function absoluteUrl(path = '/'): string {
  const clean = path.startsWith('/') ? path : `/${path}`;
  const withSlash = clean.endsWith('/') || clean.includes('.') ? clean : `${clean}/`;
  return `${SITE.url}${withSlash}`;
}

/** Non-empty social links as [key, url] pairs, ready to render. */
export function activeSocialLinks(): Array<[keyof typeof SITE.social, string]> {
  return Object.entries(SITE.social).filter(([, v]) => v) as Array<
    [keyof typeof SITE.social, string]
  >;
}

/**
 * Размер страницы списка блога. Первая страница — `/blog/` (URL не меняется),
 * дальше — `/blog/page/2/` … (`src/pages/blog/page/[page].astro`,
 * `/blog/page/1/` не генерируется, чтобы не дублировать корень). Сетка
 * блога — 3 колонки на десктопе, поэтому число кратно трём: последняя строка
 * страницы не остаётся полупустой.
 */
export const BLOG_PAGE_SIZE = 9;
