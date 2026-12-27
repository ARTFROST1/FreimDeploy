import { t, ru } from './i18n';

/** One server-side validation failure, keyed by Ajv instancePath (e.g.
 * "/0/rating" for an array item's field, "/title" for a singleton, "/2/cta/label"
 * for a nested field) — see content-service.ts `validateCollectionValue`. */
export interface ValidationFieldError {
  path: string;
  message: string;
}

/** Thrown by `request` on a non-2xx response. `fields` is only present for
 * `{ code: 'VALIDATION' }` errors from PUT /api/content/:name and publish;
 * `code` is the server's machine-readable error code, which the login form has
 * to branch on (`TOTP_REQUIRED` asks for a second factor, `ACCOUNT_LOCKED`
 * shows a wait, `PASSWORD_CHANGE_REQUIRED` routes to the change-password
 * screen) rather than pattern-matching a human message. */
export type ApiError = Error & {
  fields?: ValidationFieldError[];
  code?: string;
  retryAfterSec?: number;
};

interface ApiResult<T> {
  success: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
    fields?: ValidationFieldError[];
    retryAfterSec?: number;
  };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, credentials: 'include' });
  // Non-JSON bodies (proxy error pages, plain "Internal Server Error") must
  // surface as a readable message, not a JSON.parse crash.
  const text = await res.text();
  let body: ApiResult<T> | null = null;
  try {
    body = JSON.parse(text) as ApiResult<T>;
  } catch {
    throw new Error(ru.serverError(res.status, text.slice(0, 120)));
  }
  if (!body.success) {
    // A mid-session 401 means the session died server-side (client revoked,
    // cookie expired). Reload instead of surfacing «Unknown client» inside
    // the editor — /api/auth/check clears the dead cookie and the app lands
    // on the login form. Auth endpoints are exempt: a failed login attempt
    // is a message for the form, not a reload.
    if (res.status === 401 && !path.startsWith('/api/auth/')) {
      window.location.assign('/');
      throw new Error(t('sessionExpired'));
    }
    const error: ApiError = new Error(body.error?.message ?? ru.requestFailed(res.status));
    if (body.error?.fields) error.fields = body.error.fields;
    if (body.error?.code) error.code = body.error.code;
    if (typeof body.error?.retryAfterSec === 'number') {
      error.retryAfterSec = body.error.retryAfterSec;
    }
    throw error;
  }
  return body.data as T;
}

/** A proof-of-work puzzle from the server, plus the nonce once solved — the
 *  whole object goes back with the login request so the server can re-verify
 *  its own signature without storing outstanding challenges. */
export interface PowChallenge {
  challenge: string;
  difficulty: number;
  expiresAt: number;
  sig: string;
}

export function fetchPowChallenge() {
  return request<PowChallenge>('/api/auth/challenge');
}

export interface LoginResult {
  authenticated: boolean;
  /** The client is still on an owner-issued password: every /api/content/*
   *  call answers 403 PASSWORD_CHANGE_REQUIRED until they change it. */
  mustChangePassword: boolean;
}

export function login(
  email: string,
  password: string,
  pow: PowChallenge & { nonce: string },
  totpCode?: string,
) {
  return request<LoginResult>('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, pow, ...(totpCode ? { totpCode } : {}) }),
  });
}

export function checkAuth() {
  return request<{
    authenticated: boolean;
    mustChangePassword: boolean;
    totpEnabled: boolean;
  }>('/api/auth/check');
}

/** Client-initiated password change. Clears `mustChangePassword` and drops every
 *  OTHER session of this client (the current one survives). */
export function changePassword(currentPassword: string, newPassword: string) {
  return request<{ changed: boolean; revokedSessions: number }>('/api/auth/password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}

export function logout() {
  return request<{ loggedOut: boolean }>('/api/auth/logout', { method: 'POST' });
}

/**
 * Second factor, opt-in per client.
 *
 * Three calls rather than one toggle, because enabling must not be able to lock
 * a client out of their own portal: `setup` stores the secret INACTIVE, and only
 * `enable` — which requires a live code — makes login start demanding it. A
 * client who closes the tab halfway through is left exactly as they were.
 */
export function setupTotp(password: string) {
  return request<{ secret: string; otpauthUri: string }>('/api/auth/totp/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
}

export function enableTotp(code: string, password: string) {
  return request<{ totpEnabled: boolean }>('/api/auth/totp/enable', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, password }),
  });
}

/** Turning it off needs the password: a stolen cookie must not suffice. */
export function disableTotp(password: string) {
  return request<{ totpEnabled: boolean }>('/api/auth/totp/disable', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
}

export interface MeInfo {
  email: string;
  siteUrl: string;
}

export function fetchMe() {
  return request<MeInfo>('/api/me');
}

export interface SitePages {
  /** Site-relative pathnames the picker offers. */
  pages: string[];
  /** field key ("collection:itemId:field") → pathnames it renders on. */
  fieldPages: Record<string, string[]>;
}

/** Server-derived site structure (sitemap + per-page [data-cms] scan) — the
 * reliable source for the page picker and cross-page field focus. */
export function fetchSitePages() {
  return request<SitePages>('/api/me/pages');
}

export interface JsonSchemaDef {
  type?: string;
  description?: string;
  properties?: Record<string, JsonSchemaDef>;
  items?: JsonSchemaDef;
  /** Names of `properties` that are mandatory — same array Ajv validates
   * against server-side, so client-side "required" stars line up with what
   * a 400 VALIDATION response will actually flag. */
  required?: string[];
  /** JSON Schema `format` keyword. Two values are meaningful to the client
   * today — `'image'` on a `type: 'string'` field switches SchemaForm's
   * render from a plain textarea to the file-picker/thumbnail UI, and
   * `'ref:categories'` switches it to a `<select>` built from the
   * `categoryOptions` prop threaded down alongside `fieldErrors` (catalog
   * wave — see FieldInput in SchemaForm.tsx). Anything else (or absent)
   * falls through to the default string field, so a schema that doesn't
   * emit `format` yet (no image fields wired up server-side as of Task 15)
   * is unaffected. */
  format?: string;
  /** JSON Schema `enum` keyword (Zod's `z.enum()` → `z.toJSONSchema()`
   * emits this as a plain array of the allowed string values, alongside
   * `type: 'string'`). SchemaForm renders it as a `<select>` instead of the
   * default free-text textarea — see FieldInput. */
  enum?: string[];
  /** JSON Schema `maxItems` (arrays) — сервер отдаёт его в itemSchema
   * (Zod `.max()` → `z.toJSONSchema()`), клиент до волны каталог-UX его не
   * читал. Нужен медиа-полосам (шаг A4): ёмкость полосы массива картинок =
   * maxItems (lib/media-lanes.ts уже принимает его структурно). Отсутствует
   * — лимита нет. */
  maxItems?: number;
  /** JSON Schema `minItems` — пара к `maxItems`; вместе дают подпись «можно
   *  от N до M» под полем-списком (CMS-F10). */
  minItems?: number;
}

/** A markdown-body sub-contract for one `entries` collection — whether the
 *  catalog wave's "Подробное описание" textarea should render at all, and
 *  what to label it. */
export interface EntriesBodyContract {
  enabled: boolean;
  format: 'markdown';
  label: string;
}

/**
 * The `entries` map's per-collection contract (`content.schema.json`'s
 * `entries[name]`) — mirrors the server's `EntriesContract`
 * (client-portal/src/services/content-service.ts) field-for-field, kept in
 * sync by hand since the two repos don't share a types package. `itemSchema`
 * is typed as `JsonSchemaDef` here (narrower than the server's
 * `Record<string, unknown>`) since the client only ever hands it straight to
 * `FieldInput`/`blankItem`, same as `SchemaDoc.collections[name].itemSchema`.
 */
export interface EntriesContract {
  label: string;
  dir: string;
  ext: string;
  routeBase: string;
  body: EntriesBodyContract;
  itemSchema: JsonSchemaDef;
}

export interface SchemaDoc {
  version: number;
  collections: Record<
    string,
    {
      kind: 'array' | 'singleton';
      /** Russian display name from content.schema.json (older contracts omit it). */
      label?: string;
      filePath: string;
      singletonKey?: string;
      itemSchema: JsonSchemaDef;
      /**
       * Сколько записей вмещает коллекция. Лежит РЯДОМ с `itemSchema`, а не
       * внутри него, поэтому и на сервере проверяется отдельно
       * (`validateCollectionValue`), и здесь его надо читать отдельно —
       * иначе UI даёт добавлять сверх лимита и ломать вёрстку сайта
       * (CMS-F7, живой прогон 2026-08-30).
       */
      maxItems?: number;
    }
  >;
  /** Entries-коллекции (catalog wave) — a distinct namespace from
   *  `collections`, always a directory of individually addressable Markdown
   *  files rather than one JSON file. Absent on contracts predating the
   *  catalog wave, so a site with no `entries` stanza at all is simply a
   *  `SchemaDoc` with this field missing rather than a parse failure. */
  entries?: Record<string, EntriesContract>;
}

export function fetchSchema() {
  return request<SchemaDoc>('/api/me/schema');
}

export interface CollectionData {
  kind: 'array' | 'singleton';
  schema: JsonSchemaDef;
  value: unknown;
  hasDraft: boolean;
  /** См. `SchemaDoc.collections[].maxItems` — лимит длины коллекции. */
  maxItems?: number;
}

export function fetchCollection(name: string) {
  return request<CollectionData>(`/api/content/${name}`);
}

/** CMS-F5: все коллекции одним запросом — редактор раньше грузил их
 *  последовательными fetchCollection и вставал на 10+ секунд. */
export function fetchAllCollections() {
  return request<Record<string, CollectionData>>('/api/content');
}

export function saveCollection(name: string, value: unknown) {
  return request<{ saved: boolean }>(`/api/content/${name}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value }),
  });
}

export function publishCollection(name: string) {
  return request<{ value: unknown; redeploy: unknown | null; redeployError?: string }>(
    `/api/content/${name}/publish`,
    { method: 'POST' },
  );
}

export function fetchDeployStatus() {
  return request<{ status?: string; error?: string } | null>('/api/deploy-status');
}

/**
 * Upload an image field's file to the portal (Task 14's
 * `POST /api/content/upload`, multipart, field name `file`) and get back a
 * draft-only placeholder path (`fd-upload://<uuid>.<ext>`) to store as the
 * field's value until publish moves it to a real site asset (Task 16). Must
 * NOT set a `Content-Type` header — the browser fills in the multipart
 * boundary itself; `request()`'s `fetch` call is reused as-is (it only
 * touches `init.headers` when a caller passes one), so nothing extra is
 * needed here for that.
 */
export function uploadImage(file: File) {
  const formData = new FormData();
  formData.append('file', file);
  return request<{ tempPath: string }>('/api/content/upload', {
    method: 'POST',
    body: formData,
  });
}

/**
 * File-backed "entries" collections (catalog wave, Task 8's
 * `client-portal/src/routes/entries.ts`) — CRUD over one Markdown file per
 * item, addressed by `slug` rather than an array index. A distinct API
 * surface from `fetchCollection`/`saveCollection`/`publishCollection` above:
 * those own one whole JSON file (array or singleton), these own a directory
 * of individually addressable files with their own optimistic-concurrency
 * token (`sha`) per file.
 */
export interface EntrySummary {
  slug: string;
  frontmatter: Record<string, unknown>;
  hasBody: boolean;
  sha: string;
}

export interface EntryDetail extends EntrySummary {
  body: string;
}

/** `GET /api/entries/:collection`'s `contract` slice — display-only fields
 *  for the list screen. Deliberately NOT the full `EntriesContract`:
 *  `itemSchema` is omitted server-side (see entries.ts's route comment) since
 *  the SPA already has it via `fetchSchema()`'s `SchemaDoc.entries`. */
export interface EntriesListContract {
  label: string;
  routeBase: string;
  body: EntriesBodyContract;
}

export function listEntries(collection: string) {
  return request<{ entries: EntrySummary[]; contract: EntriesListContract }>(
    `/api/entries/${encodeURIComponent(collection)}`,
  );
}

export function readEntry(collection: string, slug: string) {
  return request<EntryDetail>(
    `/api/entries/${encodeURIComponent(collection)}/${encodeURIComponent(slug)}`,
  );
}

export interface EntryWriteResult {
  slug: string;
  /**
   * Present whenever the write actually attempted a redeploy — as an
   * object on success, or `null` alongside `redeployError` if triggering it
   * failed (see `withRedeploy` in entries.ts). CREATE only calls
   * `withRedeploy` on the non-draft branch, so both keys are absent
   * entirely for a `frontmatter.draft === true` create. UPDATE differs
   * (final review B2): it calls `withRedeploy` unconditionally, so both
   * keys are present even for a `draft === true` update (draft:true on an
   * existing entry means "unpublish this", which is exactly as
   * build-relevant as publishing it). Callers that need to know "did this
   * write actually attempt a redeploy" should check `'redeploy' in result`,
   * not `!draft`.
   */
  redeploy?: unknown;
  redeployError?: string;
}

/**
 * Create (`slug === null`, `PUT /api/entries/:collection`) or update (`slug`
 * given, `PUT /api/entries/:collection/:slug`) one entry.
 *
 * `sha` is REQUIRED for an update — the server 400s `SHA_REQUIRED` without
 * it (R-1: no silent last-write-wins overwrite). Callers must carry the
 * `sha` from the last `readEntry`/`saveEntry` response and re-supply it on
 * every save; a mismatch (someone else's concurrent edit) comes back as a
 * 409 `CONFLICT`, not a clobber.
 */
export function saveEntry(
  collection: string,
  slug: string | null,
  frontmatter: Record<string, unknown>,
  body: string,
  sha?: string,
) {
  const path =
    slug === null
      ? `/api/entries/${encodeURIComponent(collection)}`
      : `/api/entries/${encodeURIComponent(collection)}/${encodeURIComponent(slug)}`;
  return request<EntryWriteResult>(path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(slug === null ? { frontmatter, body } : { frontmatter, body, sha }),
  });
}

/**
 * `sha` (§5.3) — версия записи, которую видит форма. Необязателен: сервер без
 * него удаляет как раньше, по слугу. С ним удаление записи, изменившейся после
 * того, как её показали, отвечает 409 CONFLICT — форма покажет «Запись
 * изменена в другом месте» вместо тихого сноса чужой версии.
 */
export function deleteEntry(collection: string, slug: string, sha?: string) {
  const query = sha ? `?sha=${encodeURIComponent(sha)}` : '';
  return request<{ deleted: boolean; redeploy?: unknown; redeployError?: string }>(
    `/api/entries/${encodeURIComponent(collection)}/${encodeURIComponent(slug)}${query}`,
    { method: 'DELETE' },
  );
}
