/**
 * Коды редиректа между адресами проекта — одно умолчание на всю систему.
 *
 * QA F-43. Умолчанием было 308 «постоянный», и это делало настройку доменов
 * необратимой на глазах у владельца: сервер применяет смену немедленно, но
 * браузер, один раз увидевший постоянный редирект, кэширует его и дальше ходит
 * по запомненному пути, не спрашивая сервер вовсе. Со стороны это выглядит как
 * «панель не применяет настройку», и никакая проверка изнутри панели этого не
 * опровергает — `curl` показывает верное, браузер владельца показывает старое.
 *
 * Поэтому умолчание — 307 «временный». Постоянный остаётся доступен как
 * осознанный выбор: он полезен ровно тогда, когда адрес переезжает навсегда и
 * это уже решено. У Vercel в том же диалоге по той же причине предвыбран
 * 307 Temporary.
 *
 * Константа живёт в @fd/shared, потому что умолчание зашито в четырёх местах —
 * схема БД, валидатор запроса, рендер конфига Caddy и панель. Разъехавшись, они
 * дают домен, который в интерфейсе показан временным, а в браузере остаётся
 * постоянным.
 */
export const REDIRECT_STATUS_CODES = [301, 302, 307, 308] as const;

export type RedirectStatus = (typeof REDIRECT_STATUS_CODES)[number];

export const DEFAULT_REDIRECT_STATUS: RedirectStatus = 307;

/** 301/308 браузер кэширует; 302/307 спрашивает сервер каждый раз. */
export function isPermanentRedirect(status: number): boolean {
  return status === 301 || status === 308;
}

export function isRedirectStatus(status: number): status is RedirectStatus {
  return (REDIRECT_STATUS_CODES as readonly number[]).includes(status);
}

export interface RedirectStatusOption {
  value: RedirectStatus;
  label: string;
  permanent: boolean;
}

/**
 * Порядок — очередь предпочтения, а не числовая: сначала то, что стоит выбирать
 * по умолчанию, постоянные ниже. Устаревшие 302/301 не выброшены — они меняют
 * метод запроса на GET, и иногда переезжающему сайту нужно именно это.
 */
export const REDIRECT_STATUS_OPTIONS: readonly RedirectStatusOption[] = [
  { value: 307, label: '307 — временный', permanent: false },
  { value: 302, label: '302 — временный (устаревший)', permanent: false },
  { value: 308, label: '308 — постоянный', permanent: true },
  { value: 301, label: '301 — постоянный (устаревший)', permanent: true },
];
