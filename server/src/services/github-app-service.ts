import { createHash, createPrivateKey, createSign, randomBytes } from 'node:crypto';
import { githubApps } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { GithubAppStatus, GithubAppRepo, GithubAppWebhookSync } from '@fd/shared';
import { encrypt, decrypt } from '../lib/crypto.js';
import {
  getEncryptionKey,
  getFallbackEncryptionKeys,
  getGithubOnboarding,
} from './settings-service.js';

const GITHUB_API = 'https://api.github.com';
const USER_AGENT = 'FrostDeploy/0.1';
const API_VERSION = '2022-11-28';

/**
 * Review fix (task П3 M2): every GitHub API call here was a bare `fetch`,
 * with no timeout at all — a hung connection would hang forever. Three
 * budgets, same reasoning `detector-service.ts`'s `GITHUB_REQUEST_TIMEOUT_MS`
 * already established for this codebase:
 *
 *  - `getInstallationToken` and `listInstallationRepos` run in the DEPLOY
 *    path (`GithubAppCredentialProvider.resolveRepoCredentials`, called once
 *    per deploy while the job holds its server lease) — a hung GitHub call
 *    there stalls the whole deploy, so they get a short leash: 30s.
 *  - `exchangeManifestCode` always runs from the interactive setup-flow GET
 *    callback (owner's browser, nothing holds a lease) — the generous floor.
 *  - `verifyInstallationBelongsToApp` runs from TWO different callers with
 *    different budgets (review fix, L2 follow-up): the GET install-callback
 *    (owner's browser, no lease — gets the generous `SETUP_FLOW` floor, the
 *    default) AND `POST /api/webhooks/github-app`'s `installation.created`
 *    handler (task П3 L2's anti-confused-deputy symmetry check) — a webhook
 *    delivery is expected back in seconds or GitHub starts retrying/flagging
 *    it as failing, so that caller passes the short `WEBHOOK_VERIFY` budget
 *    explicitly via the function's optional `timeoutMs` parameter.
 */
const DEPLOY_PATH_REQUEST_TIMEOUT_MS = 30_000;
const SETUP_FLOW_REQUEST_TIMEOUT_MS = 120_000;
/** Webhook deliveries must be acknowledged quickly — GitHub expects a
 * response within seconds, not the leisurely budget an owner's browser GET
 * can afford. Exported so `webhooks.ts`'s `installation.created` handler can
 * pass it explicitly to `verifyInstallationBelongsToApp`. */
export const WEBHOOK_VERIFY_TIMEOUT_MS = 10_000;

function githubHeaders(auth?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': USER_AGENT,
    'X-GitHub-Api-Version': API_VERSION,
  };
  if (auth) headers['Authorization'] = `Bearer ${auth}`;
  return headers;
}

// ---------------------------------------------------------------------------
// Manifest-flow state (POST /api/github-app/manifest-state, GET .../callback)
// ---------------------------------------------------------------------------

/**
 * One-time CSRF-binding token for the App-creation manifest flow (task П3
 * requirement 1): the owner's browser gets a random `state`, GitHub echoes it
 * back on `redirect_url` unmodified, and the callback route consumes it
 * exactly once. Only the SHA-256 of the state is kept (never the state
 * itself) — same reasoning as pow-captcha.ts's spent-challenge set: nothing
 * useful leaks if this in-memory map were ever dumped. Pruned lazily on
 * every write, same pattern as pow-captcha.ts's `pruneSpent` — bounded by
 * TTL, cannot grow without limit under a flood.
 */
const MANIFEST_STATE_TTL_MS = 60 * 60 * 1000;
const manifestStates = new Map<string, number>();

function hashState(state: string): string {
  return createHash('sha256').update(state).digest('hex');
}

function pruneManifestStates(now: number): void {
  for (const [key, exp] of manifestStates) {
    if (exp <= now) manifestStates.delete(key);
  }
}

export function createManifestState(now: number = Date.now()): { state: string } {
  pruneManifestStates(now);
  const state = randomBytes(32).toString('hex');
  manifestStates.set(hashState(state), now + MANIFEST_STATE_TTL_MS);
  return { state };
}

/** One-time consume: deletes the entry regardless of the verdict. */
export function consumeManifestState(state: string, now: number = Date.now()): boolean {
  const key = hashState(state);
  const expiresAt = manifestStates.get(key);
  manifestStates.delete(key);
  return expiresAt !== undefined && expiresAt > now;
}

/** Test seam — reset the state set between cases. */
export function __resetManifestStates(): void {
  manifestStates.clear();
}

// ---------------------------------------------------------------------------
// Manifest builder + exchange
// ---------------------------------------------------------------------------

/**
 * The GitHub App manifest the owner's browser POSTs (as a plain HTML form,
 * not fetch — GitHub's manifest endpoint is a page, not an API) to
 * `https://github.com/settings/apps/new?state=…`. Field names
 * (`hook_attributes`, `redirect_url`, `setup_url`, `default_permissions`,
 * `default_events`) come from GitHub's actual App Manifest parameters, not
 * from the donor repos — dokploy's setup.ts only shows the exchange side,
 * and coolify's manifest form lives in a Blade template. Scope is
 * deliberately narrow: read-only Contents+Metadata, push events only — this
 * App clones and detects auto-deploy pushes, nothing else.
 */
/**
 * Маршрут вебхука App — ОДНО место на манифест и на сверку адреса ниже.
 * Разойдись они, панель «чинила» бы вебхук на путь, которого не слушает.
 */
export const GITHUB_APP_WEBHOOK_PATH = '/api/webhooks/github-app';

export function buildAppManifest(panelOrigin: string): Record<string, unknown> {
  // GitHub App names are globally unique; a random suffix keeps a retried
  // manifest submission (e.g. the owner reloading the create-app page) from
  // colliding with a previous attempt.
  const suffix = randomBytes(4).toString('hex');
  return {
    name: `FrostDeploy-${suffix}`,
    url: panelOrigin,
    hook_attributes: {
      url: `${panelOrigin}${GITHUB_APP_WEBHOOK_PATH}`,
      active: true,
    },
    redirect_url: `${panelOrigin}/api/github-app/callback`,
    setup_url: `${panelOrigin}/api/github-app/install-callback`,
    public: false,
    default_permissions: {
      contents: 'read',
      metadata: 'read',
    },
    default_events: ['push'],
  };
}

export interface ManifestConversionResult {
  id: number;
  slug: string;
  html_url: string;
  client_id: string;
  client_secret: string;
  webhook_secret: string;
  pem: string;
}

/**
 * `POST /app-manifests/{code}/conversions` — the one-time exchange that
 * turns the manifest-creation `code` GitHub redirected back with into real
 * App credentials. Unauthenticated by design (the `code` itself is the
 * secret, and it's single-use on GitHub's side).
 */
export async function exchangeManifestCode(code: string): Promise<ManifestConversionResult> {
  const res = await fetch(`${GITHUB_API}/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: 'POST',
    headers: githubHeaders(),
    signal: AbortSignal.timeout(SETUP_FLOW_REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`GitHub App manifest exchange failed: ${res.status} ${res.statusText}`);
  }
  return (await res.json()) as ManifestConversionResult;
}

// ---------------------------------------------------------------------------
// Persistence — single-row table
// ---------------------------------------------------------------------------

export type GithubAppRow = typeof githubApps.$inferSelect;

export function getGithubApp(db: DbClient): GithubAppRow | null {
  return db.select().from(githubApps).get() ?? null;
}

/**
 * Replaces whatever App config exists (there is only ever one — db.md-style
 * single-row invariant, same shape as `settings`). Secrets are encrypted
 * here, never handed to the caller in plaintext form beyond this call.
 */
export function saveGithubAppFromManifest(db: DbClient, data: ManifestConversionResult): void {
  const key = getEncryptionKey();
  db.delete(githubApps).run();
  db.insert(githubApps)
    .values({
      appId: data.id,
      slug: data.slug,
      htmlUrl: data.html_url,
      clientId: data.client_id,
      clientSecretEnc: encrypt(data.client_secret, key),
      webhookSecretEnc: encrypt(data.webhook_secret, key),
      pemEnc: encrypt(data.pem, key),
      installationId: null,
    })
    .run();
  invalidateInstallationCaches();
}

export function setInstallationId(db: DbClient, installationId: number): void {
  db.update(githubApps).set({ installationId }).run();
  invalidateInstallationCaches();
}

/**
 * Clears the stored installation id — used both by the "App uninstalled"
 * webhook event and, implicitly, by a fresh `saveGithubAppFromManifest`.
 * When `installationId` is passed (webhook case) the clear only applies if
 * it matches the currently stored id, so a stale/duplicate `deleted`
 * delivery for an installation that was already replaced can't wipe a
 * newer one. Returns whether a row was actually changed.
 */
export function clearInstallationId(db: DbClient, installationId?: number): boolean {
  const row = getGithubApp(db);
  if (!row || row.installationId === null) return false;
  if (installationId !== undefined && row.installationId !== installationId) return false;
  db.update(githubApps).set({ installationId: null }).run();
  invalidateInstallationCaches();
  return true;
}

/**
 * Сбрасывает ОБА процесс-локальных кэша установки — токена и списка
 * репозиториев (§4.1).
 *
 * Зовётся из КАЖДОГО писателя строки `github_apps`, и это не «на всякий
 * случай»: пока сброс существовал только тестовым сидом
 * `__resetInstallationTokenCache`, в продакшне не сбрасывалось ничего.
 * Ключевание кэшей парой (`appId`, `installationId`) закрывает первую
 * половину дыры — пересозданный App с новым `app_id` больше не получает
 * чужой токен, — но не вторую: `installation.deleted` → повторная установка
 * может вернуть ТОТ ЖЕ номер под тем же App'ом, а GitHub отзывает токен в
 * момент удаления. Без явного сброса панель до 55 минут ходила бы с мёртвым
 * токеном и получала 401 на каждом деплое.
 *
 * Оба механизма нужны вместе: ключ делает свойство структурным (будущий
 * писатель, забывший позвать сброс, всё равно не получит чужой App), сброс
 * закрывает случай, где ключ совпадает законно.
 */
function invalidateInstallationCaches(): void {
  cachedInstallationToken = null;
  cachedInstallationRepos = null;
}

export function getGithubAppStatus(db: DbClient): GithubAppStatus {
  const row = getGithubApp(db);
  if (!row) {
    return {
      configured: false,
      appId: null,
      slug: null,
      htmlUrl: null,
      installationId: null,
      installed: false,
      onboarding: getGithubOnboarding(db),
    };
  }
  return {
    configured: true,
    appId: row.appId,
    slug: row.slug,
    htmlUrl: row.htmlUrl,
    installationId: row.installationId,
    installed: row.installationId !== null,
    onboarding: getGithubOnboarding(db),
  };
}

/**
 * Common decrypt path for the three App secret columns — mirrors
 * project-service.ts's `decryptWebhookSecret`: tries ENCRYPTION_KEY then
 * ENCRYPTION_KEY_OLD, never throws, logs one detail-free line on failure.
 */
function decryptGithubAppSecret(ciphertext: string, label: string): string | null {
  try {
    return decrypt(ciphertext, getEncryptionKey(), getFallbackEncryptionKeys());
  } catch (err) {
    console.error(
      `[github-app-service] failed to decrypt ${label}: ${
        err instanceof Error ? err.message : 'unknown error'
      }`,
    );
    return null;
  }
}

/** Decrypts the webhook secret for `POST /api/webhooks/github-app` to verify against. */
export function decryptGithubAppWebhookSecret(row: GithubAppRow): string | null {
  return decryptGithubAppSecret(row.webhookSecretEnc, 'webhook secret');
}

// ---------------------------------------------------------------------------
// RS256 App JWT (short-lived, mints installation tokens)
// ---------------------------------------------------------------------------

/**
 * App-level JWT per GitHub's App auth flow: RS256 over `{iat,exp,iss}`,
 * signed with the App's private key, on `node:crypto` alone (no jsonwebtoken
 * dependency — new dependencies are blocked for this task). `iat` is backdated
 * 60s to tolerate clock drift between this host and GitHub's; `exp` is capped
 * at 8 minutes (GitHub's own hard limit is 10). Rewritten by meaning from
 * frost's `createJWT` (frost carries no LICENSE file, so only the technique —
 * base64url header/payload, `createSign('RSA-SHA256')` — is reused, not the
 * code).
 */
export function createAppJwt(
  appId: number,
  privateKeyPem: string,
  now: number = Math.floor(Date.now() / 1000),
): string {
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = { iat: now - 60, exp: now + 8 * 60, iss: String(appId) };
  const headerB64 = Buffer.from(JSON.stringify(header)).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  const key = createPrivateKey(privateKeyPem);
  const signature = createSign('RSA-SHA256').update(signingInput).sign(key, 'base64url');
  return `${signingInput}.${signature}`;
}

// ---------------------------------------------------------------------------
// Install-callback anti-confused-deputy check
// ---------------------------------------------------------------------------

/**
 * Confirms an `installation_id` actually belongs to THIS App, by asking
 * GitHub directly under the App's own JWT. Adapted by meaning from
 * coolify's `githubInstallationBelongsToApp` (Apache-2.0) —
 * `_research/coolify/app/Http/Controllers/Webhook/Github.php` around line
 * 570: mint a JWT, `GET /app/installations/{id}`, compare `app_id`.
 *
 * Two callers, two budgets:
 *  - The (session-gated but still externally-triggered) GET install-callback:
 *    an untrusted `installation_id` query parameter — without this check a
 *    malicious link (`/api/github-app/install-callback?installation_id=
 *    <attacker's own app's installation>`) could get a foreign installation's
 *    id persisted, letting that installation's token be minted as if it were
 *    ours. Runs in the owner's browser, no lease held — uses the default
 *    `SETUP_FLOW_REQUEST_TIMEOUT_MS`.
 *  - `POST /api/webhooks/github-app`'s `installation.created` handler (task
 *    П3 L2, symmetry with the GET path above) — GitHub expects the webhook
 *    response back in seconds, so that caller MUST pass a short `timeoutMs`
 *    explicitly (`WEBHOOK_VERIFY_TIMEOUT_MS`); the 120s default would leave
 *    the delivery hanging and get the webhook flagged as failing/retried.
 */
export async function verifyInstallationBelongsToApp(
  db: DbClient,
  installationId: number,
  timeoutMs: number = SETUP_FLOW_REQUEST_TIMEOUT_MS,
): Promise<boolean> {
  const app = getGithubApp(db);
  if (!app) return false;
  const pem = decryptGithubAppSecret(app.pemEnc, 'private key');
  if (!pem) return false;
  const jwt = createAppJwt(app.appId, pem);
  try {
    const res = await fetch(`${GITHUB_API}/app/installations/${installationId}`, {
      headers: githubHeaders(jwt),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { app_id?: number };
    return data.app_id === app.appId;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Installation access tokens
// ---------------------------------------------------------------------------

export class GithubAppNotConfiguredError extends Error {
  constructor() {
    super('GitHub App is not configured or not installed');
    this.name = 'GithubAppNotConfiguredError';
  }
}

interface CachedInstallationToken {
  /**
   * Ключ — ПАРА, а не один номер установки (§4.1). Токен выписан приватным
   * ключом конкретного App'а; App заменяем (`saveGithubAppFromManifest`
   * сносит строку и кладёт новую), а номер установки при этом может
   * совпасть. Ключ по одному `installationId` отдавал бы токен, выписанный
   * под чужой PEM.
   */
  appId: number;
  installationId: number;
  token: string;
  expiresAt: number;
}

/**
 * Process-local cache — one installation, one token in flight at a time (this
 * is a single-owner panel, never multi-tenant). Refreshed 5 minutes before
 * GitHub's own `expires_at` (installation tokens live 1h), same margin
 * pattern as session-service.ts's idle window.
 */
let cachedInstallationToken: CachedInstallationToken | null = null;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** Test seam — reset the token cache between cases. */
export function __resetInstallationTokenCache(): void {
  cachedInstallationToken = null;
}

/**
 * `getInstallationToken(): Promise<string>` (task П3 interface): mints — or
 * returns the still-fresh cached — installation access token for the
 * configured App. Throws `GithubAppNotConfiguredError` when there is no App
 * row or it has never completed installation; callers that want the PAT
 * fallback instead of a throw should check `getGithubApp`/`getGithubAppStatus`
 * first (see `repo-credentials.ts`'s `GithubAppCredentialProvider`).
 */
export async function getInstallationToken(
  db: DbClient,
  now: number = Date.now(),
): Promise<string> {
  const app = getGithubApp(db);
  if (!app || app.installationId === null) {
    throw new GithubAppNotConfiguredError();
  }

  if (
    cachedInstallationToken &&
    cachedInstallationToken.appId === app.appId &&
    cachedInstallationToken.installationId === app.installationId &&
    cachedInstallationToken.expiresAt > now
  ) {
    return cachedInstallationToken.token;
  }

  const pem = decryptGithubAppSecret(app.pemEnc, 'private key');
  if (!pem) throw new Error('GitHub App private key could not be decrypted');
  const jwt = createAppJwt(app.appId, pem);

  const res = await fetch(`${GITHUB_API}/app/installations/${app.installationId}/access_tokens`, {
    method: 'POST',
    headers: githubHeaders(jwt),
    signal: AbortSignal.timeout(DEPLOY_PATH_REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`GitHub App: failed to mint installation token (${res.status})`);
  }
  const data = (await res.json()) as { token: string; expires_at: string };
  cachedInstallationToken = {
    appId: app.appId,
    installationId: app.installationId,
    token: data.token,
    expiresAt: new Date(data.expires_at).getTime() - TOKEN_REFRESH_MARGIN_MS,
  };
  return data.token;
}

// ---------------------------------------------------------------------------
// Installation repository listing
// ---------------------------------------------------------------------------

interface RawInstallationRepo {
  id: number;
  full_name: string;
  private: boolean;
  default_branch: string;
}

/** `Link: <...>; rel="next"` header parsing — same shape GitHub uses everywhere it paginates. */
function nextLinkUrl(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(',')) {
    const match = part.match(/<([^>]+)>;\s*rel="next"/);
    if (match) return match[1] ?? null;
  }
  return null;
}

interface CachedInstallationRepos {
  /** Пара, по той же причине, что и у кэша токена выше (§4.1). */
  appId: number;
  installationId: number;
  repos: GithubAppRepo[];
  expiresAt: number;
}

/**
 * Process-local cache списка репозиториев установки, той же формы, что и кэш
 * токена выше.
 *
 * ЗАЧЕМ. `repoAccessibleToInstallation` ниже спрашивает этот список, а её
 * зовёт `tryInstallationToken` в `repo-credentials.ts` — то есть КАЖДОЕ
 * обращение панели к GitHub: список коммитов, список веток, автоопределение
 * при создании проекта, предпросмотр env, каждый деплой. До починки QA F-7
 * App-путь был ровно один (клонирование), и полная пагинация на вызов почти
 * не была видна; после — девять точек, и на живой инсталляции с 70
 * репозиториями один такой поход занимал 622 мс.
 *
 * TTL короткий намеренно: состав установки меняет владелец на стороне GitHub,
 * панель об этом узнаёт только вебхуком `installation` (и то не про смену
 * набора репозиториев). Минута — компромисс между «не бить по API на каждый
 * чих» и «не держать протухший ответ так долго, чтобы это мешало».
 * Смена `installation_id` ИЛИ самого App'а инвалидирует кэш немедленно, не
 * дожидаясь TTL: список чужой установки не должен пережить ни переустановку
 * приложения, ни его пересоздание — см. `invalidateInstallationCaches` (§4.1).
 */
let cachedInstallationRepos: CachedInstallationRepos | null = null;
const REPOS_CACHE_TTL_MS = 60 * 1000;

/** Test seam — reset the repo-list cache between cases. */
export function __resetInstallationReposCache(): void {
  cachedInstallationRepos = null;
}

/**
 * `GET /api/github-app/repos` (task П3 requirement 4): every repository the
 * installation can see, fully paginated via the `Link` header — adapted by
 * meaning from frost's `listInstallationRepos` (no LICENSE file, technique
 * only: walk `rel="next"` until it's gone). Результат кэшируется — см.
 * `cachedInstallationRepos` выше.
 *
 * `force: true` обходит кэш. Нужен там, где владелец СПРАШИВАЕТ состояние
 * явно («Проверить доступ» на `/settings/github`): отдать ему минутной
 * давности ответ значит соврать про то, ради чего он нажал кнопку — и скрыть
 * недоступность GitHub за успешным `200`. Горячий путь выдачи кредов, наоборот,
 * обязан идти через кэш: он зовётся на каждом обращении к GitHub.
 */
export async function listInstallationRepos(
  db: DbClient,
  opts: { force?: boolean; now?: number } = {},
): Promise<GithubAppRepo[]> {
  const now = opts.now ?? Date.now();
  const app = getGithubApp(db);
  const installationId = app?.installationId ?? null;
  if (
    !opts.force &&
    cachedInstallationRepos &&
    app !== null &&
    installationId !== null &&
    cachedInstallationRepos.appId === app.appId &&
    cachedInstallationRepos.installationId === installationId &&
    cachedInstallationRepos.expiresAt > now
  ) {
    return cachedInstallationRepos.repos;
  }

  const token = await getInstallationToken(db);
  const headers = githubHeaders(token);

  const repos: GithubAppRepo[] = [];
  let url: string | null = `${GITHUB_API}/installation/repositories?per_page=100`;
  while (url) {
    const res: Response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(DEPLOY_PATH_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`GitHub App: failed to list installation repos (${res.status})`);
    }
    const body = (await res.json()) as { repositories: RawInstallationRepo[] };
    for (const r of body.repositories) {
      repos.push({
        id: r.id,
        fullName: r.full_name,
        private: r.private,
        defaultBranch: r.default_branch,
      });
    }
    url = nextLinkUrl(res.headers.get('Link'));
  }

  // Кэшируем только при известной установке: без неё `getInstallationToken`
  // выше уже бросил бы, но проверка держит инвариант «в кэше всегда лежит
  // список КОНКРЕТНОЙ установки» явным.
  if (app !== null && installationId !== null) {
    cachedInstallationRepos = {
      appId: app.appId,
      installationId,
      repos,
      expiresAt: now + REPOS_CACHE_TTL_MS,
    };
  }
  return repos;
}

// ---------------------------------------------------------------------------
// Адрес вебхука App вслед за доменом панели (ROADMAP §8.0)
// ---------------------------------------------------------------------------

/**
 * Сверку зовут из формы настроек (браузер владельца ждёт ответа) и при
 * старте панели (никто не ждёт). Пятнадцать секунд хватает на два запроса к
 * GitHub с запасом и не держат форму дольше, чем владелец готов смотреть на
 * спиннер.
 */
const WEBHOOK_SYNC_TIMEOUT_MS = 15_000;

/** Адрес, на который App обязан слать вебхуки для панели на этом домене. */
export function githubAppWebhookUrl(panelDomain: string): string {
  return `https://${panelDomain}${GITHUB_APP_WEBHOOK_PATH}`;
}

/**
 * Привести адрес вебхука App к текущему домену панели.
 *
 * ЗАЧЕМ. `buildAppManifest` зашивает адрес вебхука в App при создании, а
 * домен панели потом меняется. GitHub продолжает слать пуши на прежнее имя;
 * если его уже нет в конфиге Caddy, запрос обрывается на TLS и не доживает
 * даже до журнала панели — автодеплой мёртв, и в логах панели об этом ни
 * строки. Живой инцидент: 203.31.40.195, панель переехала с
 * `frostdeploy.freim.work` на `panel.freim.work`, восемь провалившихся
 * доставок за три дня (27–29.09.2026), нашлось только через
 * `GET /app/hook/deliveries`.
 *
 * ПОЧЕМУ ЭТО ВООБЩЕ МОЖНО. Долг §8.0 утверждал, что URL'ы App «меняются только
 * на GitHub». Для вебхука это неверно: `PATCH /app/hook/config` принимает JWT
 * самого App, а приватный ключ лежит у панели. Для `redirect_url`/`setup_url`
 * API действительно нет — но они нужны лишь при переустановке App, не
 * автодеплою.
 *
 * Меняется ТОЛЬКО `url`. Секрет вебхука не трогается: он совпадает с
 * `github_apps.webhook_secret_enc`, и любая правка разорвала бы проверку
 * подписи в `routes/webhooks.ts`.
 *
 * Никогда не бросает: отказ GitHub, сломанный ключ и таймаут приходят как
 * `failed` с адресом, который владельцу остаётся вписать руками.
 */
export async function syncGithubAppWebhookUrl(
  db: DbClient,
  opts: { panelDomain: string | null; mtlsActive: boolean; timeoutMs?: number },
): Promise<GithubAppWebhookSync> {
  const app = getGithubApp(db);
  if (!app) return { status: 'not-configured' };
  if (!opts.panelDomain) return { status: 'no-domain' };

  const to = githubAppWebhookUrl(opts.panelDomain);
  const timeoutMs = opts.timeoutMs ?? WEBHOOK_SYNC_TIMEOUT_MS;
  const failed = (error: string): GithubAppWebhookSync => ({ status: 'failed', to, error });

  const pem = decryptGithubAppSecret(app.pemEnc, 'private key');
  if (!pem) return failed('не удалось расшифровать приватный ключ App');

  try {
    const headers = githubHeaders(createAppJwt(app.appId, pem));

    const current = await fetch(`${GITHUB_API}/app/hook/config`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!current.ok) return failed(`GitHub ответил ${current.status} на чтение настроек вебхука`);
    const { url: from } = (await current.json()) as { url?: string };

    if (from === to) return { status: 'unchanged', url: to, mtlsBlocked: opts.mtlsActive };

    const res = await fetch(`${GITHUB_API}/app/hook/config`, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: to }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return failed(`GitHub ответил ${res.status} на смену адреса вебхука`);

    return { status: 'updated', from: from ?? '', to, mtlsBlocked: opts.mtlsActive };
  } catch (err) {
    // Текст — от нашего fetch/JWT-кода (таймаут, сеть, битый ключ), никогда
    // не тело ответа GitHub: секретов в нём быть не может.
    return failed(err instanceof Error ? err.message : 'неизвестная ошибка');
  }
}

// ---------------------------------------------------------------------------
// Repo URL canonicalisation (webhook repo matching + access check)
// ---------------------------------------------------------------------------

const GITHUB_HOST = 'github.com';

// адаптировано из coolify (Apache-2.0): canonicalManualWebhookRepository /
// normalizeManualWebhookRepositoryPath, _research/coolify/app/Http/
// Controllers/Webhook/Concerns/MatchesManualWebhookApplications.php:65-107 —
// reduced to GitHub's owner/repo shape and made case-insensitive up front
// (coolify compares with strtolower() at the call site instead; folding it
// in here means every caller gets that for free).
//
// Review fix (task П3 L1): the original version discarded the host entirely
// for any scheme:// or git@host: form, so `https://gitlab.com/acme/shop`
// and `https://github.com/acme/shop` canonicalized to the SAME string
// ('acme/shop'). That let webhooks.ts's push fan-out match a genuine GitHub
// push against an unrelated project whose `repoUrl` merely happened to
// share an owner/repo path on a DIFFERENT host — a false deploy of the
// wrong codebase. A URL (or scp-style git@host:) that names an explicit
// non-github.com host now returns null — "not comparable to a GitHub repo"
// — same as an unparseable one. A bare `owner/repo` (no scheme, no host —
// the shape both a webhook payload's `repository.full_name` and a
// manually-typed value take) has no host to check and is accepted as-is.
export function canonicalGithubRepo(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw === '') return null;

  let path: string | null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      if (url.hostname.toLowerCase() !== GITHUB_HOST) return null;
      path = url.pathname;
    } catch {
      path = null;
    }
  } else if (raw.startsWith('git@') && raw.includes(':')) {
    // scp-style SSH: git@github.com:owner/repo.git — host is between '@' and ':'.
    const host = raw.slice('git@'.length, raw.indexOf(':'));
    if (host.toLowerCase() !== GITHUB_HOST) return null;
    path = raw.slice(raw.indexOf(':') + 1);
  } else {
    path = raw;
  }
  if (!path) return null;

  path = (path.split(/[?#]/)[0] ?? '').trim();
  path = path.replace(/^\/+|\/+$/g, '');
  path = path.replace(/\.git$/i, '');
  if (path === '') return null;
  return path.toLowerCase();
}

/**
 * Whether `repoUrl` names one of the installation's accessible repositories —
 * the gate `GithubAppCredentialProvider` checks before handing out an
 * installation token for a clone (task П3 interface: "если App настроен и
 * репозиторий доступен установке").
 */
export async function repoAccessibleToInstallation(
  db: DbClient,
  repoUrl: string,
): Promise<boolean> {
  return (await resolveInstallationRepo(db, repoUrl)) !== null;
}

/**
 * Тот же поиск, что и `repoAccessibleToInstallation`, но отдающий САМ
 * репозиторий, а не «да/нет» (§4.3).
 *
 * Развёрнуто из предиката, потому что в найденной строке уже лежит числовой
 * `id` — личность репозитория, переживающая перенос и переименование, — и
 * выбрасывать её было чистой потерей: список установки и так запрашивается и
 * кэшируется на каждом обращении к GitHub. Засев `projects.github_repo_id`
 * поэтому не стоит НИ ОДНОГО дополнительного запроса наружу.
 */
export async function resolveInstallationRepo(
  db: DbClient,
  repoUrl: string,
): Promise<GithubAppRepo | null> {
  const target = canonicalGithubRepo(repoUrl);
  if (!target) return null;
  const repos = await listInstallationRepos(db);
  return repos.find((r) => canonicalGithubRepo(r.fullName) === target) ?? null;
}
