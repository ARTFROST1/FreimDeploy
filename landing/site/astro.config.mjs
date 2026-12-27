import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import starlight from '@astrojs/starlight';
import { unified } from '@astrojs/markdown-remark';
import { remarkReferenceLinks } from './scripts/remark-reference-links.mjs';
import tailwindcss from '@tailwindcss/vite';

/**
 * Dev-only: снимает годовой кэш с картинок `astro:assets`.
 *
 * В деве оптимизированная картинка живёт по адресу вида
 * `/_image/?href=…/photo.jpg&w=330&f=webp` — в нём НЕТ хеша содержимого
 * (в отличие от прод-сборки, где хеш зашит в имя файла), а отдаётся она с
 * `cache-control: public, max-age=31536000`. Итог: правишь файл в
 * `src/assets/`, адрес не меняется — и браузер год показывает старую версию,
 * даже не спрашивая сервер. Выглядит как «правка не применилась», хотя на
 * диске и в сборке всё верно; лечится только hard-reload'ом.
 *
 * Astro-middleware сюда не годится: `/_image` в деве обслуживает Vite ещё до
 * роутера Astro. Поэтому перехватываем на уровне dev-сервера Vite и
 * подменяем только этот заголовок и только для `/_image`. `apply: 'serve'`
 * гарантирует, что в прод-сборку плагин не попадает вовсе — immutable-кэш
 * хешированных ассетов остаётся как есть.
 *
 * Портировано из Les-Mubles (astro.config.mjs) без изменений в механике.
 */
function devImageNoStore() {
  return {
    name: 'starter:dev-image-no-store',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.startsWith('/_image')) {
          const setHeader = res.setHeader.bind(res);
          res.setHeader = (name, value) =>
            String(name).toLowerCase() === 'cache-control'
              ? setHeader(name, 'no-store, must-revalidate')
              : setHeader(name, value);
        }
        next();
      });
    },
  };
}

// Канонический адрес продакшена. Из него выводится всё SEO-техническое:
// canonical, sitemap, OG-теги, JSON-LD. Обязан совпадать с `SITE.url` в
// src/config/site.ts — расхождение даёт битые canonical (антипаттерн §10.17),
// и это стережёт тест src/config/__tests__/site-url.test.ts.
//
// GitHub Pages проектного репозитория отдаёт сайт с подпутём, поэтому origin
// и base разнесены: site — только схема и хост, base — подпуть. Появится свой
// домен: SITE_BASE становится '/', а SITE.url теряет хвост.
const SITE_ORIGIN = 'https://artfrost1.github.io';
const SITE_BASE = '/FreimDeploy';

export default defineConfig({
  site: SITE_ORIGIN,
  base: SITE_BASE,

  /**
   * Локали. Русский — по умолчанию и без префикса (`/`), английский — под
   * `/en/`. Отсюда Astro заполняет `Astro.currentLocale`, а из него всё
   * остальное: `<html lang>`, hreflang, переключатель языка и выбор источника
   * контента (`src/lib/i18n-content.ts`). Третья локаль добавляется здесь и в
   * `src/i18n/index.ts` — правки в компонентах не потребуются.
   */
  i18n: {
    defaultLocale: 'ru',
    locales: ['ru', 'en'],
    routing: { prefixDefaultLocale: false },
  },
  // Always end URLs with a trailing slash. Keep this consistent with every
  // internal link (href="/about/") so canonical URLs never differ from what
  // the crawler requests.
  trailingSlash: 'always',

  // ── Rendering mode ──────────────────────────────────────────────────
  // Лендинг Freim Deploy живёт на GitHub Pages: чистая статика, серверных
  // роутов нет и адаптер не подключается.
  output: 'static',

  // ── 301 redirects (site migrations) ─────────────────────────────────
  // When replacing an old site, map EVERY old URL that had traffic/links to
  // its closest new page — link equity and index entries survive the move.
  // ⚠️ With trailingSlash:'always' NEVER add '/x' → '/x/' rules: '/x' and
  // '/x/' are the SAME route (normalizes into a self-redirect loop). Only
  // add CROSS-page moves (old URL → different new URL):
  // redirects: {
  //   '/old-page.html': '/new-page/',
  //   '/shop/category/': '/catalog/',
  // },

  // ── Whitespace between inline elements ──────────────────────────────
  // Astro 7 defaults to compressHTML:'jsx' — whitespace BETWEEN elements is
  // dropped, so `<span>a</span>\n<span>b</span>` renders "ab", not "a b".
  // Every component here spaces its inline children with flex+gap (see
  // Breadcrumbs.astro), so the default is safe and we keep
  // the smaller HTML. If you add markup that leans on source whitespace to
  // separate words, either add an explicit {' '} or set compressHTML:true
  // to restore the pre-v7 HTML-aware behaviour.

  // ── Prefetch ─────────────────────────────────────────────────────────
  // 'hover' loads a page the moment the user shows intent (tap-start on
  // touch). The 'viewport' strategy would fetch every link that scrolls
  // into view — on a footer with 20 links that's ~100 KB of HTML competing
  // with images for mobile bandwidth.
  prefetch: {
    prefetchAll: true,
    defaultStrategy: 'hover',
  },

  // ── Картинки ─────────────────────────────────────────────────────────
  // Файлы из src/assets/ проходят через astro:assets (sharp): ресайз,
  // webp, srcset, width/height. Глобальный `layout` НЕ включаем сознательно:
  // он инжектит инлайновые стили размеров, которые конфликтуют с
  // Tailwind-утилитами (`h-full w-full object-cover`) на всех фоновых
  // картинках стартера. Ширины задаёт <ContentImage> явными `widths`.
  image: {
    responsiveStyles: false,
    service: { entrypoint: 'astro/assets/services/sharp' },
  },

  markdown: {
    processor: unified({ remarkPlugins: [[remarkReferenceLinks, { base: SITE_BASE }]] }),
  },

  integrations: [
    starlight({
      title: 'Freim Deploy',
      disable404Route: true,
      head: [
        { tag: 'meta', attrs: { property: 'og:image', content: SITE_ORIGIN + SITE_BASE + '/og/og-card.jpg' } },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1280' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '640' } },
      ],
      customCss: ['./src/styles/docs.css'],
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/ARTFROST1/FreimDeploy' },
      ],
      sidebar: [
        { label: 'Documentation overview', link: '/docs/' },
        {
          label: 'Getting started',
          items: ['docs/install', 'docs/first-deploy', 'docs/frostdeploy-json', 'docs/environment-variables'],
        },
        {
          label: 'Operating Freim Deploy',
          items: ['docs/domains', 'docs/servers', 'docs/cms-portal', 'docs/operations'],
        },
      ],
    }),
    sitemap({
      /**
       * Языковые пары в карте сайта. Без этого блока `/` и `/en/` уезжают в
       * sitemap как две независимые страницы, и поисковик решает сам, не
       * дубликаты ли они. С ним каждая запись несёт `xhtml:link` на свою
       * пару — тот же сигнал, что hreflang в <head>, но там, где краулер
       * читает его до захода на страницу.
       */
      i18n: {
        defaultLocale: 'ru',
        locales: { ru: 'ru', en: 'en' },
      },
      // Never index internal/machine routes, nor pages that render `noindex`
      // themselves — держать их вне карты сайта тоже правильно: иначе краулеру
      // уходит сигнал «индексируй» для URL, чей собственный <meta
      // name="robots"> говорит обратное.
      //
      // Правовые страницы (/privacy-policy/, /terms/) в списке НЕТ намеренно:
      // публикация политики в свободном доступе — прямое требование ч. 2
      // ст. 18.1 152-ФЗ, и прятать её от поиска нет ни правовых, ни
      // маркетинговых оснований. (Пока это заглушки, у них стоит собственный
      // noindex — уберите его вместе с заменой текстов на реальные.)
      filter: (page) =>
        // Служебная витрина компонентов (src/pages/ui-kit/) — noindex, для
        // выбора блоков при сборке сайта и ручной QA, не страница сайта.
        !page.includes('/ui-kit/') && !page.includes('/404'),
      serialize(item) {
        const url = item.url;
        item.lastmod = new Date().toISOString().split('T')[0];

        if (url === `${SITE_ORIGIN}${SITE_BASE}/`) {
          item.priority = 1.0;
          item.changefreq = 'weekly';
        } else if (
          url.includes('/privacy') ||
          url.includes('/terms') ||
          url.includes('/legal')
        ) {
          item.priority = 0.3;
          item.changefreq = 'yearly';
        } else {
          item.priority = 0.7;
          item.changefreq = 'monthly';
        }
        return item;
      },
    }),
  ],

  vite: {
    plugins: [tailwindcss(), devImageNoStore()],
    // ── Кэш Vite: у сборки свой, отдельно от dev-сервера ──────────────
    // По умолчанию `astro dev` и `astro build` делят node_modules/.vite/deps,
    // и сборка переписывает его под собой у живого dev-сервера: имена файлов
    // хэшированные, после сборки старых больше нет. Открытая вкладка дёргает
    // исчезнувший модуль (первой падает dev-панель — audit/xray/toolbar),
    // Vite отвечает полной перезагрузкой, та валится на `astro:server-app.js`
    // — и демон остаётся жив, но битый: 500 и NoManifestAvailableError на
    // каждый рендер, пока его не убьёшь руками.
    //
    // Особенно больно потому, что `npm test` начинается со сборки, а
    // `astro dev` живёт фоновым демоном сутками — связь между «прогнал тесты»
    // и «сайт лёг» неочевидна совершенно.
    //
    // Кэш оптимизатора зависимостей — чистая оптимизация скорости, на
    // результат сборки он не влияет, поэтому развести их безопасно.
    cacheDir: process.argv.includes('build') ? 'node_modules/.vite-build' : 'node_modules/.vite',
  },
});
