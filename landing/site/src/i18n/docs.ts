/**
 * Содержимое раздела документации (`/docs/`, `/en/docs/`).
 *
 * ЧТО ЭТО ЗА СТРАНИЦА. Не портал документации и не генератор: справочник живёт
 * markdown-файлами в публичных репозиториях, и переносить его сюда значило бы
 * завести вторую копию, которая начнёт расходиться с первой на первой же
 * правке. Здесь — вход: что такое платформа, что такое шаблон сайта, как они
 * соединяются, и таблица «страница → что в ней», от которой ссылки ведут в
 * настоящие доки.
 *
 * ПОЧЕМУ В КОДЕ, А НЕ В КОЛЛЕКЦИИ. По той же границе, что и остальной
 * английский контент (см. `src/i18n/index.ts`): это наш текст о нашем
 * продукте, CMS-портал его не правит, а вторая копия схемы ради него сделала
 * бы формы в портале, которых никто не заполняет.
 *
 * ЯЗЫК СПРАВОЧНИКА. Сами markdown-страницы английские — обе половины, и
 * платформа, и шаблон. Русская версия страницы об этом говорит прямо
 * (`refsNote`), а не делает вид, что ссылка ведёт на перевод.
 */
import type { Locale } from './index';

/** Публичные репозитории, в которых лежат справочные страницы. */
export const DOC_REPOS = {
  platform: 'https://github.com/ARTFROST1/FreimDeploy/blob/main/docs',
  template: 'https://github.com/ARTFROST1/FreimSite/blob/main/docs/en',
} as const;

export const TEMPLATE_REPO = 'https://github.com/ARTFROST1/FreimSite';

export interface DocsProduct {
  id: 'platform' | 'template';
  name: string;
  body: string[];
  ctaLabel: string;
  ctaHref: string;
}

export interface DocsGroup {
  id: 'platform' | 'template';
  title: string;
  base: string;
  items: { file: string; text: string }[];
}

export interface DocsContent {
  title: string;
  lead: string;
  products: DocsProduct[];
  chainTitle: string;
  chainLead: string;
  chain: { title: string; text: string }[];
  refsTitle: string;
  refsNote: string;
  groups: DocsGroup[];
  footnote: string;
}

const PLATFORM_PAGES = [
  'first-deploy',
  'frostdeploy-json',
  'environment-variables',
  'domains',
  'servers',
  'operations',
  'cms-portal',
] as const;

const TEMPLATE_PAGES = ['quick-start', 'content', 'cms', 'deploy', 'structure'] as const;

export const DOCS: Record<Locale, DocsContent> = {
  ru: {
    title: 'Документация',
    lead: 'Freim Deploy — платформа деплоя на своём сервере. FreimSite — шаблон сайта, который на ней растёт. Здесь написано, что делает каждый, как они соединяются и где лежит справочник.',
    products: [
      {
        id: 'platform',
        name: 'Freim Deploy',
        body: [
          'Платформа деплоя на вашем VDS: сборка из Git, автоматический HTTPS, история релизов с откатом за секунду. Node 22, SQLite, Caddy и systemd — без Docker, без Kubernetes и без стороннего аккаунта, который видит, что вы выкатываете.',
          'Одна панель управляет несколькими серверами и любым числом проектов по SSH. Фреймворк определяется сам: Next.js, Astro, Nuxt, SvelteKit, Remix, Python и обычная статика. Деплой запускается кнопкой, командой или по git push, когда подключён вебхук.',
        ],
        ctaLabel: 'Как поставить',
        ctaHref: '/#install',
      },
      {
        id: 'template',
        name: 'FreimSite',
        body: [
          'Официальный шаблон сайта под платформу: стартер на Astro 7, а не конструктор страниц. SEO-каркас, острова, ноль JavaScript по умолчанию и два десятка контент-коллекций со схемами Zod — форма контента проверяется на сборке, а не угадывается.',
          'От обычного стартера его отличает разметка, а не инструменты: каждый блок, который клиент может захотеть поправить, несёт контракт из data-атрибутов. Его читает и пишет отдельное приложение — CMS-портал. Открывать редактор кода клиенту для этого не нужно ни разу.',
        ],
        ctaLabel: 'Открыть шаблон',
        ctaHref: TEMPLATE_REPO,
      },
    ],
    chainTitle: 'Как они соединяются',
    chainLead:
      'По отдельности каждый мало что значит: шаблон — это репозиторий, пока его никто не собирает, а платформа — движок сборки, пока ей нечего выкатывать. Вместе получается путь от репозитория до клиента, который правит свой сайт сам.',
    chain: [
      {
        title: 'Репозиторий',
        text: 'Сайт начинается из FreimSite — или из любого репозитория, который платформа умеет собрать.',
      },
      {
        title: 'Панель',
        text: 'Freim Deploy забирает код, определяет фреймворк и собирает релиз.',
      },
      {
        title: 'Живой сайт со своим доменом',
        text: 'HTTPS выпускается сам; релиз выезжает, только когда пройдёт проверку.',
      },
      {
        title: 'Клиент правит сам',
        text: 'Он открывает CMS-портал, кликает по заголовку или цене прямо на живой странице и печатает.',
      },
      {
        title: 'Коммит и деплой',
        text: 'Правка становится коммитом в Git, платформа её выкатывает. Редактор кода клиент не открывает никогда.',
      },
    ],
    refsTitle: 'Справочник',
    refsNote:
      'Страницы справочника лежат в публичных репозиториях обычным markdown и написаны по-английски — обе половины.',
    groups: [
      {
        id: 'platform',
        title: 'Freim Deploy — платформа',
        base: DOC_REPOS.platform,
        items: [
          { file: 'first-deploy', text: 'От свежей установки до первого сайта на HTTPS' },
          {
            file: 'frostdeploy-json',
            text: 'Файл конфигурации проекта: сборка, команда запуска, статика, монорепы, python-воркеры, несколько сервисов из одного репозитория',
          },
          {
            file: 'environment-variables',
            text: 'Переменные сборки против переменных выполнения: какие доезжают до сборки и почему секреты — нет',
          },
          {
            file: 'domains',
            text: 'Адреса платформы, свои домены, wildcard-запись, сертификаты, www и редиректы',
          },
          { file: 'servers', text: 'Как добавить в панель ещё сервер и что делает bootstrap' },
          {
            file: 'operations',
            text: 'Обновления, откаты, упавший сайт, бэкапы, секреты, удаление платформы',
          },
          { file: 'cms-portal', text: 'Портал, в котором клиент правит контент своего сайта' },
        ],
      },
      {
        id: 'template',
        title: 'FreimSite — шаблон',
        base: DOC_REPOS.template,
        items: [
          { file: 'quick-start', text: 'Поставить шаблон и запустить его локально' },
          {
            file: 'content',
            text: 'Правило всех контент-коллекций: редактируемого текста в коде компонентов не бывает',
          },
          {
            file: 'cms',
            text: 'Как клиент правит сайт: контракт разметки, который читает и пишет CMS-портал',
          },
          {
            file: 'deploy',
            text: 'Выкладка шаблона на Freim Deploy и почему frostdeploy.json сохраняет своё имя',
          },
          { file: 'structure', text: 'Устройство каталогов проекта' },
        ],
      },
    ],
    footnote:
      'Freim Deploy и FreimSite распространяются по лицензии MIT.',
  },

  en: {
    title: 'Documentation',
    lead: 'Freim Deploy is a self-hosted deploy platform. FreimSite is the site template built for it. This page explains what each one does, how they connect, and where the reference lives.',
    products: [
      {
        id: 'platform',
        name: 'Freim Deploy',
        body: [
          'A deploy platform for a VDS you already pay for: builds from Git, automatic HTTPS, and a release history you can roll back in about a second. Node 22, SQLite, Caddy and systemd — no Docker, no Kubernetes, and no vendor account watching what you ship.',
          'One panel drives several servers and any number of projects over SSH. Framework detection covers Next.js, Astro, Nuxt, SvelteKit, Remix, Python and plain static output. A deploy starts from a click, a command, or a git push once a webhook is connected.',
        ],
        ctaLabel: 'How to install it',
        ctaHref: '/#install',
      },
      {
        id: 'template',
        name: 'FreimSite',
        body: [
          'The official site template for the platform: an Astro 7 starter, not a page builder. SEO groundwork, islands, zero JavaScript by default, and about twenty content collections defined with Zod schemas — the shape of a page is validated at build time rather than guessed at.',
          'What sets it apart from a generic starter is markup, not tooling. Every block a client might reasonably want to change carries a small data-attribute contract, read and written by a separate app: the CMS portal. Nothing about it asks the client to open a code editor.',
        ],
        ctaLabel: 'Open the template',
        ctaHref: TEMPLATE_REPO,
      },
    ],
    chainTitle: 'How they connect',
    chainLead:
      'Neither does much alone: the template is a repository until something builds and serves it, and the platform is a build-and-serve engine until it has something worth deploying. Together they make one path, from a repository to a client editing their own site.',
    chain: [
      {
        title: 'Repository',
        text: 'Start a site from FreimSite, or point the platform at any repo it can build.',
      },
      {
        title: 'Panel',
        text: 'Freim Deploy pulls it, detects the framework, and builds the release.',
      },
      {
        title: 'A live site on its own domain',
        text: 'HTTPS is issued automatically; the release goes live once its health check passes.',
      },
      {
        title: 'The client edits it themselves',
        text: 'They open the CMS portal, click a heading or a price on the live page, and type.',
      },
      {
        title: 'Committed and redeployed',
        text: 'The edit becomes a Git commit and the platform ships it. No code editor, ever, for the client.',
      },
    ],
    refsTitle: 'Reference',
    refsNote:
      'The reference pages live in the public repositories as plain Markdown, English throughout — both halves.',
    groups: [
      {
        id: 'platform',
        title: 'Freim Deploy — the platform',
        base: DOC_REPOS.platform,
        items: [
          { file: 'first-deploy', text: 'From a fresh install to your first site live on HTTPS' },
          {
            file: 'frostdeploy-json',
            text: 'The configuration reference: build, start command, static output, monorepos, python workers, several services in one repository',
          },
          {
            file: 'environment-variables',
            text: 'Build time versus runtime, which variables reach the build and why secrets do not',
          },
          {
            file: 'domains',
            text: 'Platform addresses, custom domains, the wildcard record, certificates, www, redirects',
          },
          { file: 'servers', text: 'Adding more servers to one panel, and what the bootstrap does' },
          {
            file: 'operations',
            text: 'Updates, rollbacks, a site that is down, backups, secrets, uninstalling',
          },
          { file: 'cms-portal', text: 'The optional portal where clients edit their own content' },
        ],
      },
      {
        id: 'template',
        title: 'FreimSite — the template',
        base: DOC_REPOS.template,
        items: [
          { file: 'quick-start', text: 'Install and run the template locally' },
          {
            file: 'content',
            text: 'The rule behind every content collection: no editable text lives in component code',
          },
          {
            file: 'cms',
            text: 'How a client edits the site: the markup contract the CMS portal reads and writes',
          },
          {
            file: 'deploy',
            text: 'Deploying the template to Freim Deploy, and why frostdeploy.json keeps its name',
          },
          { file: 'structure', text: "The project's directory layout" },
        ],
      },
    ],
    footnote:
      'Freim Deploy and FreimSite are MIT licensed.',
  },
};

/** Все страницы справочника — для теста, который сверяет ссылки с реальностью. */
export const DOC_PAGES = {
  platform: PLATFORM_PAGES,
  template: TEMPLATE_PAGES,
} as const;
