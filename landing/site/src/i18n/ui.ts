/**
 * Служебные подписи интерфейса — то, что не является контентом и не живёт в
 * коллекциях: подписи кнопок копирования, aria-подписи, заголовки колонок
 * таблицы сравнения, названия этапов деплоя, строка про релиз.
 *
 * ПОЧЕМУ РЯДОМ, А НЕ ДВУМЯ ФАЙЛАМИ. Локали лежат в одном объекте, ключ к ключу:
 * пропущенный перевод видно глазами при правке, а не только тестом. Тест
 * (`__tests__/parity.test.ts`) всё равно есть — он ловит то, что глаз пропустит.
 *
 * ЧЕГО ЗДЕСЬ НЕТ. Русских текстов страницы: они в `src/content/**` и их правит
 * портал. Здесь только то, что портал не показывает и показывать не должен.
 */
import type { Locale } from './index';

export interface UiStrings {
  /** Шапка и переключатель. */
  openMenu: string;
  closeMenu: string;
  navMain: string;
  navMobile: string;
  switchLocale: string;
  /** Кнопка «Скопировать для AI» и её меню. */
  copyForAi: string;
  copyIdle: string;
  copyDone: string;
  moreOptions: string;
  promptTerminalTitle: string;
  promptTerminalSub: string;
  promptChatTitle: string;
  promptChatSub: string;
  downloadAgents: string;
  downloadAgentsSub: string;
  openLlms: string;
  openLlmsSub: string;
  /** Блок установки. */
  readInstaller: string;
  /** Хвост строки о релизе в первом экране. Без точки на конце: строка —
   *  звено цепочки «тег · дата · темп», а не предложение. */
  releaseLine: (v: { tag: string; date: string; pace: number; days: number }) => string;
  /** Этапы деплоя — константа продукта, но подписи переводятся. */
  deploySteps: { title: string; description: string }[];
  /** Заголовки колонок таблицы сравнения (первая — пустая). */
  compareHeaders: [string, string, string, string];
  /** Строка стека под числами (systemd / Caddy / SQLite). */
  stack: { name: string; text: string }[];
  /** Подписи слоёв защиты, снаружи внутрь. */
  securityLayers: { server: string; panel: string; secrets: string; site: string };
  /** Подпись схемы слоёв для читалки: `{list}` — перечисление слоёв. */
  securityDiagramLabel: (list: string) => string;
  /** Подпись кнопки «вариант для чата» в блоке установки. */
  chatVariant: string;
  /** Короткое описание продукта в подвале. По-русски совпадает с
   *  `SITE.description` (то же предложение, что уходит в meta), по-английски —
   *  его перевод: JSON-LD и meta остаются русскими, они описывают сайт целиком. */
  blurb: string;
  /** Демо-блок. */
  openDemo: string;
  /** Ссылка на документацию в шапке. */
  docsLink: string;
  /** Подвал. */
  privacyLink: string;
  /** Уведомление о cookie: текст до ссылки, подпись ссылки, кнопка. */
  cookieText: string;
  cookieLink: string;
  cookieAccept: string;
  /** Хлебные крошки. */
  crumbHome: string;
}

/** Русское склонение существительного при числительном (см. lib/utils.ts). */
function pluralRu(n: number, forms: [string, string, string]): string {
  const abs = Math.abs(n) % 100;
  if (abs >= 11 && abs <= 14) return forms[2];
  const last = abs % 10;
  if (last === 1) return forms[0];
  if (last >= 2 && last <= 4) return forms[1];
  return forms[2];
}

export const UI: Record<Locale, UiStrings> = {
  ru: {
    openMenu: 'Открыть меню',
    closeMenu: 'Закрыть меню',
    navMain: 'Основная навигация',
    navMobile: 'Мобильная навигация',
    switchLocale: 'Switch to English',
    copyForAi: 'Скопировать для AI',
    copyIdle: 'Копировать',
    copyDone: 'Скопировано',
    moreOptions: 'Другие варианты',
    promptTerminalTitle: 'Для Claude Code, Cursor, Codex',
    promptTerminalSub: 'Агент сам ходит по SSH и ставит платформу',
    promptChatTitle: 'Для ChatGPT или Claude в браузере',
    promptChatSub: 'Агент ведёт вас и диктует команды по одной',
    downloadAgents: 'Скачать',
    downloadAgentsSub: 'Пошаговый runbook файлом',
    openLlms: 'Открыть',
    openLlmsSub: 'Оглавление сайта для LLM',
    readInstaller: 'Прочитать install.sh',
    releaseLine: ({ pace, days }) =>
      `${pace} ${pluralRu(pace, ['релиз', 'релиза', 'релизов'])} за последние ${days} ${pluralRu(days, ['день', 'дня', 'дней'])}`,
    deploySteps: [
      { title: 'Fetch', description: 'получение кода' },
      { title: 'Checkout', description: 'нужный коммит' },
      { title: 'Install', description: 'зависимости' },
      { title: 'Build', description: 'сборка' },
      { title: 'Sync', description: 'выкладка релиза' },
      { title: 'Restart', description: 'перезапуск' },
      { title: 'Health', description: 'проверка' },
    ],
    compareHeaders: ['', 'Vercel, Netlify', 'Coolify, Dokploy, CapRover', 'Freim Deploy'],
    stack: [
      { name: 'systemd', text: 'держит процессы' },
      { name: 'Caddy', text: 'домены и сертификаты' },
      { name: 'SQLite', text: 'состояние панели в одном файле' },
    ],
    securityLayers: {
      server: 'Сервер',
      panel: 'Панель',
      secrets: 'Секреты',
      site: 'Сайт клиента',
    },
    securityDiagramLabel: (list) => `Слои защиты снаружи внутрь: ${list}`,
    chatVariant: 'Вариант для чата в браузере',
    blurb:
      'Self-hosted платформа деплоя на ваш VPS: сборка из GitHub, автоматический HTTPS, откат в один клик и CMS-портал для клиента. Без Docker, от 1 ГБ RAM.',
    openDemo: 'Открыть живое демо',
    docsLink: 'Документация',
    privacyLink: 'Политика конфиденциальности',
    cookieText: 'Пользуясь сайтом, вы соглашаетесь с использованием cookies и',
    cookieLink: 'политикой конфиденциальности',
    cookieAccept: 'Принять',
    crumbHome: 'Главная',
  },

  en: {
    openMenu: 'Open menu',
    closeMenu: 'Close menu',
    navMain: 'Main navigation',
    navMobile: 'Mobile navigation',
    switchLocale: 'Переключить на русский',
    copyForAi: 'Copy for AI',
    copyIdle: 'Copy',
    copyDone: 'Copied',
    moreOptions: 'More options',
    promptTerminalTitle: 'For Claude Code, Cursor, Codex',
    promptTerminalSub: 'The agent runs the install over SSH itself',
    promptChatTitle: 'For ChatGPT or Claude in a browser',
    promptChatSub: 'The agent walks you through it, one command at a time',
    downloadAgents: 'Download',
    downloadAgentsSub: 'The install runbook as a file',
    openLlms: 'Open',
    openLlmsSub: 'Machine-readable index of this site',
    readInstaller: 'Read install.sh',
    releaseLine: ({ pace, days }) =>
      `${pace} ${pace === 1 ? 'release' : 'releases'} in the last ${days} days`,
    deploySteps: [
      { title: 'Fetch', description: 'pull the code' },
      { title: 'Checkout', description: 'the right commit' },
      { title: 'Install', description: 'dependencies' },
      { title: 'Build', description: 'build' },
      { title: 'Sync', description: 'publish the release' },
      { title: 'Restart', description: 'restart' },
      { title: 'Health', description: 'health check' },
    ],
    compareHeaders: ['', 'Vercel, Netlify', 'Coolify, Dokploy, CapRover', 'Freim Deploy'],
    stack: [
      { name: 'systemd', text: 'keeps the processes up' },
      { name: 'Caddy', text: 'domains and certificates' },
      { name: 'SQLite', text: 'the panel state in a single file' },
    ],
    securityLayers: {
      server: 'Server',
      panel: 'Panel',
      secrets: 'Secrets',
      site: 'Client site',
    },
    securityDiagramLabel: (list) => `Protection layers, outside in: ${list}`,
    chatVariant: 'The browser-chat variant',
    blurb:
      'A self-hosted deploy platform for your own VPS: builds from GitHub, automatic HTTPS, one-click rollback and a CMS portal for the client. No Docker, from 1 GB of RAM.',
    openDemo: 'Open the live demo',
    docsLink: 'Docs',
    privacyLink: 'Privacy Policy',
    cookieText: 'By using this site you agree to cookies and to the',
    cookieLink: 'privacy policy',
    cookieAccept: 'Accept',
    crumbHome: 'Home',
  },
};

export function ui(locale: Locale): UiStrings {
  return UI[locale];
}
