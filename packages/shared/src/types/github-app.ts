/** Состояние первого запуска панели относительно GitHub (спека 2026-09-06):
 *  `pending` — мастер прошёл без PAT, панель ещё не подключена к GitHub;
 *  `dismissed` — владелец нажал «Позже», редиректов нет, баннер остаётся;
 *  `done` — App установлен или сохранён валидный PAT; ОТСУТСТВИЕ ключа в
 *  настройках тоже читается как `done` — установки до этой волны не меняют
 *  поведения. */
export const GITHUB_ONBOARDING_STATES = ['pending', 'dismissed', 'done'] as const;
export type GithubOnboardingState = (typeof GITHUB_ONBOARDING_STATES)[number];

/**
 * Non-secret projection of `packages/db/src/schema/github-app.ts`'s single
 * row, for the settings UI (task П3, ROADMAP §4.1). Never carries
 * `clientSecretEnc`/`webhookSecretEnc`/`pemEnc` — those stay server-side.
 */
export interface GithubAppStatus {
  /** False when no App has ever been created via the manifest flow. */
  configured: boolean;
  appId: number | null;
  slug: string | null;
  htmlUrl: string | null;
  installationId: number | null;
  /** `configured && installationId !== null` — the shape the UI branches on. */
  installed: boolean;
  /** См. GithubOnboardingState — состояние экрана первого запуска. */
  onboarding: GithubOnboardingState;
}

/** One repository the installation can access — GET /api/github-app/repos. */
export interface GithubAppRepo {
  id: number;
  fullName: string;
  private: boolean;
  defaultBranch: string;
}

/**
 * Сверка адреса вебхука GitHub App с текущим доменом панели (ROADMAP §8.0).
 *
 * `buildAppManifest` зашивает адрес вебхука в App в момент создания, а домен
 * панели потом может смениться. App при этом продолжает слать пуши на имя,
 * которое больше не отвечает, — и автодеплой умирает молча: на отказе TLS
 * запрос не доживает даже до журнала панели (живой инцидент на 203.31.40.195,
 * 27–29.09.2026). Панель держит приватный ключ App и умеет поправить адрес
 * сама (`PATCH /app/hook/config`); этот тип — отчёт о том, что получилось.
 *
 * `mtlsBlocked` — адрес верный, но доставка всё равно не пройдёт: mTLS панели
 * требует клиентский сертификат на весь хост, включая маршрут вебхука, а
 * GitHub его не предъявит. Сказать об этом обязательно — «вебхук переведён»
 * без этой оговорки было бы враньём.
 */
export type GithubAppWebhookSync =
  /** App не создан — сверять нечего. */
  | { status: 'not-configured' }
  /** У панели нет HTTPS-адреса (голый IP) — вести вебхук некуда. */
  | { status: 'no-domain' }
  | { status: 'unchanged'; url: string; mtlsBlocked: boolean }
  | { status: 'updated'; from: string; to: string; mtlsBlocked: boolean }
  /** Поправить не вышло — `to` нужен владельцу, чтобы сделать это руками. */
  | { status: 'failed'; to: string; error: string };

/** Response of POST /api/github-app/manifest-state. */
export interface GithubAppManifestState {
  state: string;
  manifest: Record<string, unknown>;
  createUrl: string;
}
