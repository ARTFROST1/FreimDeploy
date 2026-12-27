import { api } from './client';
import type { ScreenshotStatus } from '@/lib/screenshot';
import type {
  Project,
  Domain,
  ServerProfile,
  CreateProjectInput as BaseCreateProjectInput,
  UpdateProjectInput as BaseUpdateProjectInput,
  EnvVariable,
  EnvPreviewVar,
  Service,
  DetectedService,
  DetectResult,
  CertificateInfo,
  TrafficStats,
  ManagedDatabase,
  ManagedDatabaseHealth,
  CreateDatabaseResult,
  DeleteDatabaseResult,
  RotateDatabasePasswordResult,
  PgRestorePlan,
  PgRestoreResult,
  SnapshotInfo,
} from '@fd/shared';

export interface CreateProjectInput extends BaseCreateProjectInput {
  rootDir?: string;
}

export interface UpdateProjectInput extends BaseUpdateProjectInput {
  rootDir?: string | null;
}

/** GET /:id — project plus its domains, services and the server it lives on */
export interface ProjectDetail extends Project {
  domains: Domain[];
  /** Every project has at least one (the backfilled/primary "app" service). */
  services: Service[];
  server: { id: string; name: string; host: string; profile: ServerProfile } | null;
  /**
   * True when env vars were written after the point the last successful
   * deployment read them (server/src/services/env-stale.ts) — drives the
   * "env changed since last deploy" banner on the Env page and header.
   */
  envStale: boolean;
}

export function fetchProjects() {
  return api.get<Project[]>('/api/projects');
}

export function fetchProject(id: string) {
  return api.get<ProjectDetail>(`/api/projects/${id}`);
}

/**
 * Creation queues the first deploy itself. `deployQueued` is false when the
 * commit could not be resolved (unreadable repo, bad PAT) — the project exists,
 * but there is no live console to send anyone to.
 */
export interface CreatedProject extends Project {
  deployQueued: boolean;
}

export function createProject(data: CreateProjectInput) {
  return api.post<CreatedProject>('/api/projects', data);
}

export function updateProject(id: string, data: UpdateProjectInput) {
  return api.put<Project>(`/api/projects/${id}`, data);
}

export function deleteProject(id: string) {
  return api.delete<{ deleted: boolean }>(`/api/projects/${id}`);
}

/**
 * Return type is the shared `DetectResult` (Task 2 of the blobless/
 * config-aware detector work): the server overlays frostdeploy.json onto the
 * tree-detection guess and reports per-field provenance via `sources`.
 *
 * `rootDir` (finding I-4): without this, the wizard could never reach the
 * server's "explicit user rootDir beats frostdeploy.json's rootDir"
 * precedence, and setting Root directory per the honest "nothing found"
 * hint never actually re-triggered detection scoped to it. Trimmed and
 * omitted entirely when empty — the server's zod schema
 * (`root_dir: safeRelPathSchema.optional()`) and detector-service.ts's
 * `userRootDir ? 'user' : ...` both treat "key absent" as "the user hasn't
 * typed one", which is different from (and must stay different from)
 * sending `''`: an empty string would either fail the schema or, if it
 * didn't, incorrectly mark rootDir as user-sourced.
 */
export function detectFramework(repoUrl: string, branch?: string, rootDir?: string) {
  const trimmedRootDir = rootDir?.trim();
  return api.post<DetectResult>('/api/projects/detect', {
    repo_url: repoUrl,
    branch,
    ...(trimmedRootDir ? { root_dir: trimmedRootDir } : {}),
  });
}

/**
 * Multi-service repo scan (D-P3-5) — the new-project wizard calls this
 * alongside `detectFramework` and shows an extra "Обнаружены сервисы" step
 * when it comes back with 2+ candidates. 0-1 results and the wizard behaves
 * exactly like a single-service project.
 */
export function detectServices(repoUrl: string, branch?: string) {
  return api.post<{ services: DetectedService[] }>('/api/projects/detect-services', {
    repo_url: repoUrl,
    branch,
  });
}

/**
 * Default branch + branch list for the new-project wizard's branch picker.
 * Throws (via api.get) on an invalid URL, an unreachable repo, or a private
 * repo the stored PAT can't see — callers should fall back to free-text entry
 * rather than blocking the wizard.
 */
export function fetchBranches(repoUrl: string) {
  return api.get<{ defaultBranch: string; branches: string[] }>(
    `/api/projects/branches?repo_url=${encodeURIComponent(repoUrl)}`,
  );
}

export function fetchCommits(projectId: string) {
  return api.get<Array<{ sha: string; message: string; author: string; date: string }>>(
    `/api/projects/${projectId}/commits`,
  );
}

/**
 * Omitting `serviceId` reads the project's shared env set (today's
 * behaviour, unchanged). Passing it reads that service's own set (D-P3-2) —
 * 404s if the service doesn't belong to this project.
 */
export function fetchEnvVars(projectId: string, serviceId?: string) {
  const query = serviceId ? `?serviceId=${encodeURIComponent(serviceId)}` : '';
  return api.get<EnvVariable[]>(`/api/projects/${projectId}/env${query}`);
}

export function updateEnvVars(
  projectId: string,
  vars: Array<{ key: string; value: string; isSecret: boolean; buildExposed?: boolean }>,
  serviceId?: string,
) {
  const query = serviceId ? `?serviceId=${encodeURIComponent(serviceId)}` : '';
  return api.put<EnvVariable[]>(`/api/projects/${projectId}/env${query}`, vars);
}

/**
 * Decrypt one saved secret on demand — `fetchEnvVars` masks secrets in bulk
 * (`••••••••`), so a row loaded from the server carries no real value to
 * reveal client-side until this is called for that exact key. `serviceId`
 * must match the scope the row was loaded in (undefined = project's shared
 * set, a service id = that service's own set) — same scoping as `fetchEnvVars`.
 */
export function revealEnvVar(projectId: string, key: string, serviceId?: string) {
  const params = new URLSearchParams({ key });
  if (serviceId) params.set('serviceId', serviceId);
  return api.get<{ value: string }>(`/api/projects/${projectId}/env/reveal?${params}`);
}

/** `GET /:id/env/preview` response — see `server/src/services/env-preview.ts`.
 * `file.reason` discriminates *why* `available` is false: `'absent'` when the
 * repo simply has no frostdeploy.json (the ordinary case — never alarming),
 * `'unreadable'` for a real failure (bad JSON / GitHub error / network),
 * `null` when `available` is true. */
export interface EnvPreviewResponse {
  vars: EnvPreviewVar[];
  file: { available: boolean; warning: string | null; reason: 'absent' | 'unreadable' | null };
}

/**
 * "Итоговое окружение" (Task 6): the merged shared∪own∪frostdeploy.json view
 * of exactly what `serviceId`'s process will see, with each variable's
 * source. Read-only — never used to seed a save. `serviceId` is required
 * here (unlike `fetchEnvVars`'s optional one) because the preview dialog is
 * always opened for one specific service; the endpoint 404s if it doesn't
 * belong to `projectId`.
 */
export function fetchEnvPreview(projectId: string, serviceId: string) {
  return api.get<EnvPreviewResponse>(
    `/api/projects/${projectId}/env/preview?serviceId=${encodeURIComponent(serviceId)}`,
  );
}

export function setProjectDomain(projectId: string, domain: string) {
  return api.put<Project>(`/api/projects/${projectId}/domain`, { domain });
}

export function removeProjectDomain(projectId: string, domain?: string) {
  const query = domain ? `?domain=${encodeURIComponent(domain)}` : '';
  return api.delete<{ removed: string }>(`/api/projects/${projectId}/domain${query}`);
}

export interface CustomDomain {
  domain: string;
  /** Target address when this domain redirects instead of serving the site. */
  redirectTo: string | null;
  redirectStatus: number;
}

export interface ProjectAddresses {
  /** Derived <name>.<platform domain>; null when no platform domain is set. */
  platform: string | null;
  /** Whether the platform address resolves — false means no wildcard record. */
  platformReachable: boolean | null;
  custom: CustomDomain[];
  serverIp: string;
  all: string[];
  /**
   * D-P3-4 (Phase 3, Task 7): one entry per web/static service. The primary
   * service's address is the same as `platform`. Since ROADMAP §9.3 a
   * non-primary service also has a DERIVED platform subdomain
   * `<service>.<project>.<platform>` — `platformAddress` — so `address` is
   * null only when there is no platform domain to derive from at all; a
   * `services.domain` the owner set wins in `address`. Workers never appear —
   * they have no HTTP address.
   */
  services: Array<{ name: string; address: string | null; platformAddress: string | null }>;
}

export function setDomainRedirect(
  projectId: string,
  body: { domain: string; redirectTo: string | null; redirectStatus: number },
) {
  return api.patch<CustomDomain>(`/api/projects/${projectId}/domain/redirect`, body);
}

export function fetchProjectAddresses(projectId: string) {
  return api.get<ProjectAddresses>(`/api/projects/${projectId}/addresses`);
}

export function fetchProjectDnsRecords(projectId: string) {
  return api.get<{
    domain: string;
    serverIp: string;
    records: Array<{ type: string; name: string; value: string; description: string }>;
  }>(`/api/projects/${projectId}/dns-records`);
}

/**
 * Три состояния готовности домена (QA F-39): раньше проверка отвечала одним
 * словом «DNS подтверждён», и владелец читал это как «готово» — а сертификата
 * в этот момент ещё не было.
 */
export type DomainCheckState = 'ok' | 'pending' | 'failed' | 'skipped';

export interface DomainCheck {
  state: DomainCheckState;
  detail: string;
}

export interface DomainReadiness {
  domain: string;
  expectedIp: string;
  dns: DomainCheck & { actualIp?: string };
  certificate: DomainCheck & { issuer?: string; expiresAt?: string };
  https: DomainCheck & { status?: number; location?: string };
  /** Все три зелёные. Только это и означает «готово». */
  ready: boolean;
}

/** Omitting `domain` checks the project's primary domain. */
export function verifyProjectDns(projectId: string, domain?: string) {
  const query = domain ? `?domain=${encodeURIComponent(domain)}` : '';
  return api.post<{
    verified: boolean;
    sslStatus?: string;
    actualIp?: string;
    expectedIp?: string;
    readiness: DomainReadiness;
  }>(`/api/projects/${projectId}/dns-verify${query}`, {});
}

export function fetchProjectSslStatus(projectId: string) {
  return api.get<{ sslStatus: string; domain: string }>(`/api/projects/${projectId}/ssl-status`);
}

/** Live TLS handshake per bound domain (task П5, ROADMAP §3.3) — `ui/src/lib/certificate-status.ts` turns each into a badge. */
export function fetchProjectCertificates(projectId: string) {
  return api.get<{ certificates: CertificateInfo[] }>(`/api/projects/${projectId}/certificates`);
}

/**
 * Покрывает ли установленный GitHub App репозиторий ЭТОГО проекта
 * (ROADMAP §3.35). Отдельный ленивый маршрут, а не поле в `GET /:id`: ответ
 * требует похода в GitHub, а деталь проекта открывается на каждый чих.
 *
 * `covers: null` — «выяснить не удалось» (App не настроен, GitHub недоступен,
 * ключ отозван), и это НЕ то же самое, что `false`. Разбор — `repoCoverage`
 * в `ui/src/lib/auto-deploy.ts`.
 */
export function fetchGithubAppCoverage(projectId: string) {
  return api.get<{ covers: boolean | null; reason: 'no-app' | 'unavailable' | null }>(
    `/api/projects/${projectId}/github-app-coverage`,
  );
}

/* ─────────────────────── превью проекта (§3.12) ─────────────────────── */

/**
 * Адрес снятого кадра главной страницы — тот же приём, что у иконки
 * (`projectFaviconSrc` в `ui/src/lib/site-favicon.ts`): картинку грузит сам
 * `<img>`, а не `api.get`, поэтому здесь строится URL, а не запрос. 404 —
 * кадра нет, и это штатное состояние, а не отказ.
 *
 * `version` — метка съёмки лежащего кадра. Кадр отдаётся с
 * `Cache-Control: private, max-age=…`, как и иконка, поэтому сразу после
 * пересъёмки браузер показал бы прежний PNG из своего кэша: ETag он проверит
 * только по истечении max-age. Метка в query меняет сам адрес, то есть
 * отменяет кэш ровно тогда, когда кадр действительно новый.
 */
export function projectScreenshotSrc(projectId: string, version?: string | null): string {
  const id = encodeURIComponent(projectId);
  const v = version ? `?v=${encodeURIComponent(version)}` : '';
  return `/api/projects/${id}/screenshot${v}`;
}

/**
 * Состояние превью: когда снят лежащий кадр, в каком вьюпорте, не провалилась
 * ли последняя попытка и УМЕЕТ ли этот хост снимать вообще.
 *
 * Отдельный ленивый маршрут, а не поле в `GET /:id`, — по тем же причинам, по
 * которым отдельно живёт `github-app-coverage`: деталь проекта открывается на
 * каждый чих, а это состояние нужно ровно одной карточке.
 *
 * Разбор ответа — `screenshotView` в `ui/src/lib/screenshot.ts`. Отказ
 * маршрута (старый бэкенд без превью, недоступный хост) НЕ красит карточку:
 * она деградирует в фирменную заглушку, как было до §3.12.
 */
export function fetchScreenshotStatus(projectId: string) {
  return api.get<ScreenshotStatus>(`/api/projects/${projectId}/screenshot/status`);
}

/**
 * Снять кадр заново. Гейт — `manage_projects` (то же право, что у остальных
 * правок проекта); панель прячет кнопку тем же `can()`, инвариант 8.
 *
 * Ответ — то же состояние, что у чтения: съёмка синхронна и её исход известен
 * сразу, поэтому отдельного поллинга не заводим.
 *
 * КАК ПРИЕЗЖАЕТ ПРОВАЛ. Не отказом маршрута — кодом 200 с заполненными
 * `failedAt`/`failure`: «сайт не открылся» и «браузера нет» описывают
 * СОСТОЯНИЕ превью, ради которого панель и пришла, а не поломку сервера.
 * Поэтому ответ надо КЛАСТЬ в кэш состояния, а не выбрасывать ради
 * перезапроса: первый в жизни проекта провал в БД не лёг (у схемы `bytes` NOT
 * NULL, строки без кадра не существует), и в таблице его уже не будет —
 * сервер подставил его прямо сюда.
 *
 * Ровно одно исключение — `429 SCREENSHOT_BUSY`: слот занят, съёмка не
 * начиналась, и отдавать прежнее состояние значило бы соврать, что кнопка
 * сработала. Эту ветку разбирает `isScreenshotBusy` в `ui/src/lib/screenshot.ts`.
 */
export function captureScreenshot(projectId: string) {
  return api.post<ScreenshotStatus>(`/api/projects/${projectId}/screenshot`);
}

/** Daily access-log aggregate (task П5, ROADMAP §3.5) — already computed server-side, this is a plain read. */
export function fetchProjectTraffic(projectId: string, days = 7) {
  return api.get<{ stats: TrafficStats[] }>(`/api/projects/${projectId}/traffic?days=${days}`);
}

/**
 * Managed database (task П6). `health: true` makes the panel ask the HOST
 * whether Postgres answers — an SSH round-trip, so it is opt-in and the card
 * only does it on demand, never on every render.
 */
export function fetchProjectDatabase(projectId: string, opts: { health?: boolean } = {}) {
  const query = opts.health ? '?health=1' : '';
  return api.get<{ database: ManagedDatabase | null; health: ManagedDatabaseHealth | null }>(
    `/api/projects/${projectId}/database${query}`,
  );
}

export function createProjectDatabase(projectId: string) {
  return api.post<CreateDatabaseResult>(`/api/projects/${projectId}/database`);
}

/**
 * Re-authenticates: dropping a database destroys data no deploy can rebuild.
 *
 * The response carries `warning` (§3.33а) — the variable that was left in
 * place, the backup agent that could not be told. Both are things the panel
 * must SAY: by the time they are known the database is already gone, so they
 * can never be errors, and a caller that types this as `{ deleted: boolean }`
 * loses them silently.
 */
export function deleteProjectDatabase(projectId: string, password: string) {
  return api.delete<DeleteDatabaseResult>(`/api/projects/${projectId}/database`, { password });
}

/**
 * §3.17. Re-authenticates for the same reason the delete does: this changes a
 * credential a RUNNING site is holding. Until the next deploy the process keeps
 * using the connection it already opened, which is exactly what the response's
 * `warning` says out loud.
 */
export function rotateProjectDatabasePassword(projectId: string, password: string) {
  return api.post<RotateDatabasePasswordResult>(`/api/projects/${projectId}/database/password`, {
    password,
  });
}

/**
 * §3.18. Восстановление управляемой базы из ночного снимка — три ручки,
 * скоупленные ПРОЕКТОМ (карточка базы живёт на его странице, требовать
 * `manage_servers` ради своей же базы незачем).
 *
 * Список снимков берётся у сервера, где база РЕАЛЬНО создана (строка `databases`
 * помнит это сама), а не у сервера проекта.
 */
export function fetchProjectDatabaseSnapshots(projectId: string) {
  return api.get<SnapshotInfo[]>(`/api/projects/${projectId}/database/snapshots`);
}

/**
 * Читающая проверка: есть ли в этом снимке дамп ЭТОЙ базы. Пароля не просит —
 * ничего не меняет. Существует ровно затем, чтобы «в снимке дампа нет»
 * выяснилось ДО `pg_restore --clean`, а не после него.
 */
export function dryRunProjectDatabaseRestore(projectId: string, snapshotId: string) {
  return api.post<PgRestorePlan>(`/api/projects/${projectId}/database/restore/dry-run`, {
    snapshotId,
  });
}

/** Re-authenticates: `pg_restore --clean` заменяет содержимое базы целиком. */
export function restoreProjectDatabase(projectId: string, snapshotId: string, password: string) {
  return api.post<PgRestoreResult>(`/api/projects/${projectId}/database/restore`, {
    snapshotId,
    password,
  });
}

/**
 * The dump is a plain authenticated GET with `Content-Disposition: attachment`,
 * so the browser downloads it with the session cookie it already has. Going
 * through `api.get` instead would buffer a binary archive into a JSON parser.
 */
export function databaseDumpUrl(projectId: string): string {
  return `/api/projects/${projectId}/database/dump`;
}

export function issuePortalKey(id: string) {
  return api.post<{ apiKey: string }>(`/api/projects/${id}/portal-key`);
}

export function revokePortalKey(id: string) {
  // `warning` появляется, когда ключ отозван, но логин клиента в портале
  // удалить не удалось (портал выключен/недоступен) — доудалить из вкладки CMS.
  return api.delete<{ revoked: boolean; warning?: string }>(`/api/projects/${id}/portal-key`);
}

/**
 * Issues (or rotates) the git-push webhook secret (task П1). The plaintext
 * is returned exactly once — the server only ever stores it encrypted, and
 * a re-fetch of the project shows `hasWebhookSecret: true` with no way to
 * see the value again.
 */
export function issueWebhookSecret(id: string) {
  return api.post<{ secret: string }>(`/api/projects/${id}/webhook-secret`);
}

export function revokeWebhookSecret(id: string) {
  return api.delete<{ revoked: boolean }>(`/api/projects/${id}/webhook-secret`);
}

/**
 * One-click client provisioning: creates the client account on the CMS
 * portal and rotates this project's redeploy key to match. The returned
 * password is shown to the owner exactly once — the server never stores or
 * re-serves it. Throws on failure (see `ui/src/api/client.ts`); the thrown
 * Error carries `.code` (e.g. `CMS_NOT_ENABLED`, `CONFLICT`) alongside `.message`.
 */
export function grantAccess(id: string, data: { email: string; githubPat: string }) {
  return api.post<{ email: string; password: string; portalUrl: string }>(
    `/api/projects/${id}/grant-access`,
    data,
  );
}
