# Astro Starter — каркас для сайтов на заказ

Продакшн-готовый скелет сайта на **Astro 7**: SEO, аналитика, острова (islands),
контент-коллекции, готовые секции. Берёте шаблон → меняете конфиг, дизайн и
наполнение → получаете быстрый, индексируемый сайт под конкретного клиента.

Философия: **страница — это HTML, а не JavaScript**. По умолчанию 0 KB JS; острова
React подключаются точечно только там, где нужна интерактивность.

---

## Что внутри

| Область | Что готово |
| --- | --- |
| **Стек** | Astro 7 · React 19 (islands) · Tailwind v4 (`@theme` в CSS) · MDX · TypeScript strict |
| **Рендеринг** | `static` по умолчанию (деплой куда угодно) · переключение на `server` (SSR + API) одной строкой |
| **SEO** | центральный `SEO`-мап, canonical, OG/Twitter, hreflang, geo-теги, JSON-LD (Organization, WebSite, LocalBusiness, BreadcrumbList, FAQPage, BlogPosting), sitemap, RSS, IndexNow |
| **Аналитика** | Yandex Metrika (включается через `.env`), реестр целей `GOALS`, декларативный трекинг `data-goal` |
| **Секции** | Hero (`layout`: centered / split / cover), Features, Intro, StackedShowcase, Gallery, Reviews, Pricing, Map, CTA, FAQ, Team, Stats, Logos, Timeline, PageHero — варианты раскладки пропом `variant`, витрина всех компонентов на `/ui-kit/` (noindex) |
| **Лидоген** | LeadForm (vanilla, маска +7, UTM), LeadPopup (exit-intent), PromoBanner, /thanks/, hardened API-пайплайн |
| **Медиа/UI** | YandexMap (lazy + tap-guard + фолбэк), Lightbox + GalleryGrid (0 React), Marquee, ComparisonTable, TableOfContents, Modal (`<dialog>`), Toast, Tabs, Carousel (scroll-snap), VideoEmbed (YouTube/RuTube/VK, 0 запросов до клика), BeforeAfter, Tooltip, Dropdown, Pagination — всё ваниль, SPA-safe ([рецепт](docs/recipes/ui-components.md)) |
| **Ассеты** | `src/assets/` — контентные картинки под `astro:assets` (оптимизация, srcset, вечный кэш), реестр `src/lib/images/` (`registry.ts`/`resolve.ts`) + `ui/ContentImage.astro`; `public/` — только то, чему нужен стабильный URL (OG, favicon, шрифты) |
| **Motion** | data-reveal система (скролл-появление, SEO-безопасно), sticky-стек |
| **Острова React** | ContactForm (Zod + honeypot), ImageGallery (лайтбокс) — когда нужен именно React |
| **Страницы** | Главная, О нас, Галерея, Контакты, Блог (список с пагинацией `/blog/page/N/` + статья), Правовые, 404 |
| **Контент** | 19 коллекций в `src/content/**` под Zod-схемами (в т. ч. team / stats / partners / timeline); блог на MDX с валидацией frontmatter |
| **CMS** | контракт `content.schema.json` (генерируется из тех же схем) + click-to-edit разметка `data-cms` + оверлей `fd-edit.js` → клиент правит сайт через портал: и формой, и кликом по превью. Разметка защищена rot-guard-тестом по собранному HTML |
| **Формы** | статик → внешний endpoint (Formspree и т.п.); SSR → `/api/contact` (Telegram/Formspree) |
| **Производительность** | self-hosted шрифты, ленивые изображения, минимум JS, `prefers-reduced-motion` |

---

## Быстрый старт

```bash
npm install
cp .env.example .env      # заполните при необходимости
npm run dev               # http://localhost:4321
```

Скрипты:

| Команда | Действие |
| --- | --- |
| `npm run dev` | локальный сервер разработки |
| `npm run build` | сборка в `dist/` (+ postbuild IndexNow) |
| `npm run preview` | предпросмотр собранного сайта |
| `npm run check` | проверка типов и диагностика Astro |

---

## Делаете новый сайт?

Работаете с Claude Code — скажите **`/new-site`** и приложите прототип/референс:
скилл (`.claude/skills/new-site/`) проведёт весь цикл сам — разбор референса,
маппинг на готовые компоненты, чек-пойнты по палитре и составу модулей,
параллельная сборка секций, приёмка. Правила репозитория для агента — `CLAUDE.md`.

Весь процесс — от HTML-прототипа до приёмки — в одном документе:
**[docs/AGENT-PLAYBOOK.md](docs/AGENT-PLAYBOOK.md)**. Как разобрать прототип на
компоненты, снять дизайн-токены, спроектировать модель контента, связать всё с
CMS-порталом; каталог готовых компонентов и чек-лист приёмки. Скилл ведёт по
нему; работаете без скилла — прикрепляйте документ агенту вместе с прототипом.

Здесь, ниже, — только справка: **что где лежит и что менять под конкретный
сайт**. Порядок действий не дублируется, он живёт в playbook.

---

## Что менять под проект

| Файл | Что там задаётся | Подробно |
| --- | --- | --- |
| `astro.config.mjs` → `SITE_URL` | канонический домен (**обязан совпадать** с `SITE.url`) | [SEO](docs/SEO.md) |
| `src/config/site.ts` | название, юрлицо, телефон, email, адрес, координаты, соцсети, `schemaType` | [SEO](docs/SEO.md) |
| `src/config/nav.ts` | **структура** меню/футера/CTA (`id` + `href`); подписи — в контенте | [CONTENT](docs/CONTENT.md) |
| `src/config/seo.ts` | title/description/OG на каждый маршрут | [SEO](docs/SEO.md) |
| `src/styles/global.css` → `@theme` | весь бренд: цвета, шрифты, радиусы, ширина контейнера | [PLAYBOOK §3](docs/AGENT-PLAYBOOK.md) |
| `src/content/**/*.json` | контент, который правит клиент через CMS | [CONTENT](docs/CONTENT.md), [CMS-BUILDING](docs/CMS-BUILDING.md) |
| `src/content/blog/*.mdx` | статьи блога | [CONTENT](docs/CONTENT.md) |
| `src/assets/**` | контентные картинки (оптимизируются на сборке) | [IMAGES](docs/IMAGES.md) |
| `public/og/`, `public/favicon.*`, `public/fonts/` | то, чему нужен стабильный URL | [IMAGES](docs/IMAGES.md) |
| `public/robots.txt` | хост в строке `Sitemap:` | [SEO](docs/SEO.md) |
| `.env` | `PUBLIC_YANDEX_METRIKA_ID`, `PUBLIC_CONTACT_ENDPOINT`, ключ карт | [DEPLOYMENT](docs/DEPLOYMENT.md) |
| `src/pages/privacy-policy.astro`, `terms.astro` | правовые тексты (заглушки помечены `noindex`) | [LEGAL](docs/LEGAL.md) |
| `frostdeploy.json` | контракт с панелью деплоя (`static` / `node`) | [CONTENT](docs/CONTENT.md) |

⚠️ Отзывы и рейтинг — **только настоящие**: `rating.count: 0` скрывает блок,
выдуманные данные — риск ручных санкций.

---

## Документация: кто чем владеет

Правило репозитория: **у каждой темы ровно один документ-владелец.** Остальные
на него ссылаются и не пересказывают. Если нужно дополнить тему — правьте
владельца, а не заводите второе описание.

| Документ | Владеет темой | Когда открывать |
| --- | --- | --- |
| ★ **[AGENT-PLAYBOOK](docs/AGENT-PLAYBOOK.md)** | **процесс сборки сайта**: разбор прототипа, порядок работ, чек-лист приёмки, каталог компонентов | начало любого нового проекта |
| ★ **[CMS-BUILDING](docs/CMS-BUILDING.md)** | **механика CMS**: цепочка «схема → контент → коллекция → контракт → `data-cms` → тест», формат атрибутов, `cmsScope` | перед любой правкой редактируемого блока |
| **[CONTENT](docs/CONTENT.md)** | **политика контента**: что контент, что конфиг, что не выносить в CMS; блог; контракт деплоя | когда решаете, куда положить строку |
| **[GUIDE](docs/GUIDE.md)** | **принципы эффективного сайта**: конверсия, доверие, копирайтинг, порядок секций, рецепты по нишам | когда думаете *что* показать, а не *как* сверстать |
| **[ARCHITECTURE](docs/ARCHITECTURE.md)** | **карта файлов**, соглашения именования, острова vs 0-JS | «где это лежит» |
| **[IMAGES](docs/IMAGES.md)** | **система картинок**: `src/assets` vs `public`, реестр, форматы, поток CMS-загрузок, лимиты | всё про картинки |
| **[SEO](docs/SEO.md)** | мета, canonical, JSON-LD, sitemap, IndexNow + пред-запусковый чек-лист | перед запуском |
| **[PERFORMANCE](docs/PERFORMANCE.md)** | острова, шрифты, CSS, Core Web Vitals | когда медленно |
| **[DEPLOYMENT](docs/DEPLOYMENT.md)** / **[SERVER_DEPLOYMENT](docs/SERVER_DEPLOYMENT.md)** | штатный деплой через **Freim Deploy** (`frostdeploy.json` + CMS-контракт) / фолбэк: облака и свой VDS | выкатка |
| **[LEGAL](docs/LEGAL.md)** | 152-ФЗ, cookie, персданные | правовые страницы |
| **[recipes/](docs/recipes/README.md)** | **боевые рецепты сверх базы**: лид-пайплайн, карта, попапы, атрибуция, виджеты, каталог-SEO, анимации, UI-примитивы, LQIP, админка + [грабли](docs/recipes/gotchas.md) | когда базы не хватает |
| **[qa/images-manual-qa](docs/qa/images-manual-qa.md)** | ручной прогон картинок и CMS-загрузок (40 сценариев) | приёмка картинок |

Готовый каркас деплоя на VDS — папка **[`deploy/`](deploy/)** (скрипты, systemd, Caddy, CI).

> Платформа раньше называлась **FrostDeploy**; имена на диске — файл `frostdeploy.json`, пути `/opt/frostdeploy`, команда `frostdeploy` — намеренно остались старыми ради совместимости.

---

## Лицензия

Внутренний шаблон-каркас. Используйте и адаптируйте под клиентские проекты.
