/**
 * ============================================================================
 *  PER-PAGE SEO — one entry per route.
 * ----------------------------------------------------------------------------
 *  Rules of thumb:
 *    • title       50–60 chars, unique per page, primary keyword first,
 *                  brand at the end.
 *    • description 140–160 chars, one clear benefit + a soft call to action.
 *    • keywords    optional; modern engines mostly ignore the meta keyword
 *                  tag, so keep a small honest cluster or omit it.
 *    • og*         fall back to title/description if omitted.
 * ============================================================================
 */

export interface PageSeo {
  title: string;
  description: string;
  keywords?: string;
  ogTitle?: string;
  ogDescription?: string;
  ogImage?: string;
  /** Реальные размеры файла `ogImage`. Задаются, только если обложка НЕ
   *  1200×630: `og:image:width/height` — подсказка парсеру ещё до скачивания
   *  файла, и на расхождении соцсеть гасит превью молча. Совпадение с файлом
   *  проверяет `scripts/__tests__/og-images.test.ts`. */
  ogImageWidth?: number;
  ogImageHeight?: number;
  /** Что НАРИСОВАНО на обложке. По умолчанию сюда уходит `ogTitle`, и это
   *  верно, пока карточка повторяет заголовок страницы; фирменная карточка
   *  говорит своё, и alt обязан описывать её, а не страницу. */
  ogImageAlt?: string;
}

/**
 * Мета русских страниц. Английские — в `SEO_EN` ниже; ключи обязаны совпадать
 * (страж — `src/i18n/__tests__/parity.test.ts`).
 */
export const SEO: Record<string, PageSeo> = {
  home: {
    title: 'Freim Deploy — деплой сайтов на свой сервер, без Docker',
    description:
      'Self-hosted альтернатива Vercel и Netlify: сборка из GitHub, HTTPS, домены и откат в один клик на вашем VPS. CMS-портал для клиента. От 1 ГБ RAM.',
    keywords:
      'деплой на свой сервер, альтернатива vercel, self-hosted хостинг, деплой astro, деплой next.js, панель для веб-студии',
    ogTitle: 'Все сайты клиентов в одной панели. Без Docker.',
    ogDescription:
      'Подключаете GitHub-репозиторий, дальше сборка, HTTPS, домены и откат происходят сами.',
    ogImage: '/og/og-card.jpg',
    ogImageWidth: 1280,
    ogImageHeight: 640,
    ogImageAlt: 'Фирменная карточка Freim Deploy: «Your own Vercel, on your own server»',
  },

  privacyPolicy: {
    title: 'Политика конфиденциальности — Freim Deploy',
    description:
      'Как Freim Deploy собирает, хранит и защищает персональные данные посетителей сайта.',
    ogImage: '/og/og-default.jpg',
  },

  docs: {
    title: 'Документация Freim Deploy и FreimSite',
    description:
      'Что такое платформа деплоя Freim Deploy, что такое шаблон сайта FreimSite, как они соединяются и где лежит справочник по обоим.',
    keywords: 'freim deploy документация, freimsite, шаблон сайта astro, деплой на свой сервер',
    ogImage: '/og/og-default.jpg',
  },

  terms: {
    title: 'Пользовательское соглашение — Freim Deploy',
    description: 'Условия использования сайта и демонстрационной версии панели Freim Deploy.',
    ogImage: '/og/og-default.jpg',
  },
} as const;

/**
 * Мета английской версии. Только те страницы, которые существуют по-английски:
 * правовые документы остаются русскими (см. `hreflangLocales` в LegalLayout).
 */
export const SEO_EN: Record<string, PageSeo> = {
  home: {
    title: 'Freim Deploy — deploy sites to your own server, without Docker',
    description:
      'A self-hosted alternative to Vercel and Netlify: builds from GitHub, HTTPS, domains and one-click rollback on your own VPS. A CMS portal for the client. From 1 GB of RAM.',
    keywords:
      'self-hosted deploy, vercel alternative, deploy astro, deploy next.js, panel for a web studio, no docker',
    ogTitle: 'Every client site in one panel. No Docker.',
    ogDescription:
      'Connect a GitHub repository — builds, HTTPS, domains and rollbacks take care of themselves.',
    ogImage: '/og/og-card.jpg',
    ogImageWidth: 1280,
    ogImageHeight: 640,
    ogImageAlt: 'Freim Deploy brand card: “Your own Vercel, on your own server”',
  },

  docs: {
    title: 'Freim Deploy & FreimSite — Documentation',
    description:
      'What the Freim Deploy self-hosted deploy platform is, what the FreimSite template is, how they connect, and an index of every documentation page for both.',
    keywords: 'freim deploy docs, freimsite, astro site template, self-hosted deploy',
    // Обложка по умолчанию (`og-default.jpg`) говорит по-русски — на
    // английской странице она читается как чужая. Фирменная карточка
    // англоязычная, поэтому здесь стоит она.
    ogImage: '/og/og-card.jpg',
    ogImageWidth: 1280,
    ogImageHeight: 640,
    ogImageAlt: 'Freim Deploy brand card: “Your own Vercel, on your own server”',
  },
};

/** Мета по локали: страницы берут её отсюда, а не из `SEO` напрямую. */
export const SEO_BY_LOCALE = { ru: SEO, en: SEO_EN } as const;
