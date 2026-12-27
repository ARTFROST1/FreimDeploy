const USER_AGENT = 'FrostDeploy-ClientPortal/0.1';

/**
 * ─── Лимит GitHub: сколько осталось ─────────────────────────────────────────
 *
 * У fine-grained PAT'а 5000 запросов в час НА ТОКЕН, то есть на клиента.
 * Портал тратит их щедро: схема, значения коллекций, листинг каталога, чтение
 * каждой записи, байты каждой картинки. Кэши (content-service, инвариант 10
 * карты portal.md) сбивают повторные чтения, но потолок всё равно достижим —
 * массовая правка каталога, несколько вкладок, холодный старт после
 * публикации. А до §5.3 остаток был НЕВИДИМ: `x-ratelimit-remaining` никто не
 * читал, и упереться в лимит можно было молча — клиент видел бы просто
 * «ошибка загрузки» на каждом экране, а в журнале не было бы ни строчки о
 * настоящей причине.
 *
 * Поэтому: заголовки читаются на КАЖДОМ ответе GitHub, а в журнал уходит
 * предупреждение, когда остаток провалился ниже порога. Не метрика и не
 * счётчик — именно предупреждение, потому что действие у владельца ровно
 * одно: понять, что клиент упёрся в лимит, а не «портал сломался».
 *
 * ЧАСТОТА. Порог — десятая часть лимита, но не меньше 50 запросов: и для
 * штатных 5000, и для урезанного лимита это «осталось совсем мало», а не
 * «идёт обычная работа». Предупреждение дросселируется одним разом в минуту
 * на процесс: под лимитом запросы идут пачками, и без дросселя журнал забился
 * бы сотней одинаковых строк за секунды.
 *
 * ДОЛГ (осознанно не сделано здесь): условные запросы. GitHub не считает 304
 * в лимит, поэтому `If-None-Match` с запомненным ETag'ом — самый дешёвый
 * способ его растянуть. Он требует своей памяти «url → (etag, тело)» с
 * границами и аккуратности там, где sha читается ЖИВЬЁМ ради конфликтов
 * публикации (инвариант 10), — это отдельная работа, а не строчка в заголовке.
 */
const RATE_LIMIT_WARN_INTERVAL_MS = 60_000;
const RATE_LIMIT_MIN_FLOOR = 50;

export interface RateLimitState {
  remaining: number;
  limit: number;
  /** Момент сброса окна (unix-секунды из `x-ratelimit-reset`), null — нет. */
  resetAt: number | null;
}

/** Разбор трёх заголовков лимита; null — ответ пришёл не от GitHub (или из
 *  заглушки в тесте), и говорить об остатке нечего. */
export function readRateLimit(headers: Headers): RateLimitState | null {
  const remaining = Number(headers.get('x-ratelimit-remaining'));
  const limit = Number(headers.get('x-ratelimit-limit'));
  if (!Number.isFinite(remaining) || !Number.isFinite(limit) || limit <= 0) return null;
  const reset = Number(headers.get('x-ratelimit-reset'));
  return { remaining, limit, resetAt: Number.isFinite(reset) && reset > 0 ? reset : null };
}

/** Остаток, ниже которого пора кричать: десятая часть лимита, но не меньше
 *  RATE_LIMIT_MIN_FLOOR. */
export function isRateLimitLow(state: RateLimitState): boolean {
  return state.remaining <= Math.max(RATE_LIMIT_MIN_FLOOR, Math.floor(state.limit * 0.1));
}

let lastRateLimitWarnAt = 0;

/** Для тестов — дроссель живёт в модуле, а тесты идут в одном процессе. */
export function resetRateLimitWarnThrottle(): void {
  lastRateLimitWarnAt = 0;
}

function noteRateLimit(res: Response, what: string, now: number = Date.now()): void {
  const state = readRateLimit(res.headers);
  if (!state || !isRateLimitLow(state)) return;
  if (now - lastRateLimitWarnAt < RATE_LIMIT_WARN_INTERVAL_MS) return;
  lastRateLimitWarnAt = now;
  const resetIn = state.resetAt
    ? `, сброс через ${Math.max(0, state.resetAt * 1000 - now) / 1000}с`
    : '';
  console.warn(
    `GitHub API: остаток лимита ${state.remaining} из ${state.limit}${resetIn} (${what}). ` +
      'Клиент вот-вот упрётся в лимит токена — до сброса окна редактор будет отвечать ошибками.',
  );
}

/**
 * Percent-encodes each SEGMENT of a repository path for use in a GitHub
 * contents-API URL, leaving the `/` separators alone.
 *
 * WHY. The path was previously interpolated raw. Two problems follow from that.
 * A path segment that happens to contain a URL-significant character (`?`, `#`,
 * a space, non-ASCII) addresses a different file than intended — or a different
 * endpoint entirely, since `?` starts the query string and would drop the `ref`
 * parameter. And `%2e%2e` (or any other encoded traversal) survives
 * interpolation intact for the URL parser to decode and fold, which is the
 * `%2e%2e` bypass the audit reported against `resolveUploadTarget`. Encoding
 * here closes it at the point of use, so the URL always addresses exactly the
 * path the caller named, whatever that path contains.
 *
 * `encodeURIComponent` per segment rather than `encodeURI` on the whole path:
 * the latter deliberately leaves `?`, `#`, `%` and `/` untouched, i.e. exactly
 * the characters that cause the problem.
 */
export function encodeRepoPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/**
 * Префиксует site-root-относительный путь подкаталогом сайта в монорепе
 * (`portal_clients.content_root`, CMS-F1). Все контракты content.schema.json
 * называют пути от корня САЙТА (`src/content/…`, `src/assets/…`), а GitHub
 * Contents API адресует от корня РЕПОЗИТОРИЯ — эта функция и есть та единственная
 * точка перевода, и вызывается ровно на границе каждого GitHub-вызова, никогда
 * внутри контрактов. `null`/`''` — сайт в корне репо, путь проходит как есть.
 * Валидация значения (traversal, `%`-escape) — на провижне
 * (`normalizeContentRoot` в services/provision-service.ts), сюда попадает уже
 * проверенное.
 */
export function withContentRoot(contentRoot: string | null | undefined, path: string): string {
  // Paths from content.schema.json are repository-controlled. Encoding `..`
  // later is not a boundary: GitHub may decode and normalize URL segments.
  // Validate after decoding once, then only accept a relative canonical path.
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    throw new Error('Invalid repository path');
  }
  if (
    decoded !== path ||
    decoded.startsWith('/') ||
    decoded.includes('\\') ||
    decoded.includes('\0') ||
    decoded.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new Error('Invalid repository path');
  }
  return contentRoot ? `${contentRoot}/${path}` : path;
}

function contentsUrl(owner: string, repo: string, path: string): string {
  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodeRepoPath(path)}`;
}

export interface GetFileResult {
  content: string;
  sha: string;
}

/** File not found at this path/ref. Separate class because the caller (image
 * preview in the form) must respond with 404, not 500: the path comes from a
 * field value that the client may not have published. */
export class GithubNotFoundError extends Error {}

/** Thrown by `getBinaryFileContents` when the file is larger than the caller's
 * `maxBytes`. Separate class (rather than a plain `Error`) so the caller
 * (the asset route) can map this to 413 without pattern-matching a message
 * string. */
export class AssetTooLargeError extends Error {}

/** Single source of truth for the asset-preview size cap, shared by
 * `getBinaryFileContents` (which enforces it) and the `/api/content/asset`
 * route (which passes it in) — see `getBinaryFileContents` for why the
 * enforcement lives in the reader rather than the route. */
export const MAX_ASSET_BYTES = 10 * 1024 * 1024;

export async function getFileContents(
  owner: string,
  repo: string,
  path: string,
  branch: string,
  pat: string,
): Promise<GetFileResult> {
  const url = `${contentsUrl(owner, repo, path)}?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': USER_AGENT,
      Authorization: `Bearer ${pat}`,
    },
  });
  noteRateLimit(res, `чтение ${path}`);

  // Same GithubNotFoundError getBinaryFileContents already throws on 404 —
  // added so entries-service's readEntry can tell "no such file" apart from
  // any other GitHub failure via `instanceof` rather than string-matching
  // the message. Message text is unchanged (still carries the status code),
  // so this stays compatible with anything that was already matching it.
  if (res.status === 404) {
    throw new GithubNotFoundError(
      `GitHub API error fetching ${path}: ${res.status} ${res.statusText}`,
    );
  }
  if (!res.ok) {
    throw new Error(`GitHub API error fetching ${path}: ${res.status} ${res.statusText}`);
  }

  const body = (await res.json()) as { content: string; encoding: string; sha: string };
  if (body.encoding !== 'base64') {
    throw new Error(`Unexpected GitHub content encoding: ${body.encoding}`);
  }

  return { content: Buffer.from(body.content, 'base64').toString('utf-8'), sha: body.sha };
}

/**
 * Raw bytes of a file from the repository.
 *
 * WHY SEPARATE FUNCTION. `getFileContents` uses JSON representation (base64 +
 * sha) — suitable for content, but GitHub returns `content` only for files up
 * to 1 MB, while a client image can be up to 5 MB. `Accept:
 * application/vnd.github.raw` returns the body as-is, without the 1 MB limit;
 * the sha is not included, so the caller computes the ETag from the bytes
 * themselves.
 *
 * SIZE CAP. GitHub's raw representation itself only caps out at 100 MB, and
 * this is a multi-tenant process — buffering an attacker- (or just
 * careless-) sized file fully into memory before checking it is a per-request
 * memory-exhaustion knob. So `maxBytes` is enforced HERE, before
 * `arrayBuffer()`, not by the caller after the fact: we read `Content-Length`
 * off the response and reject over-limit responses without ever reading the
 * body. `Content-Length` is normally present for GitHub's raw responses, but
 * as a fallback for the rare case where a proxy strips or omits it, we still
 * check the buffered length afterwards — that path buffers up to
 * `maxBytes + 1` file's worth of body before rejecting, which is the
 * degraded-but-bounded behaviour this whole fix is meant to avoid needing.
 */
export async function getBinaryFileContents(
  owner: string,
  repo: string,
  path: string,
  branch: string,
  pat: string,
  maxBytes: number,
): Promise<Buffer> {
  const url = `${contentsUrl(owner, repo, path)}?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github.raw',
      'User-Agent': USER_AGENT,
      Authorization: `Bearer ${pat}`,
    },
  });
  noteRateLimit(res, `чтение файла ${path}`);

  if (res.status === 404) {
    throw new GithubNotFoundError(`GitHub: файл не найден: ${path}`);
  }
  if (!res.ok) {
    throw new Error(`GitHub API error fetching ${path}: ${res.status} ${res.statusText}`);
  }

  const declaredLength = Number(res.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > 0 && declaredLength > maxBytes) {
    throw new AssetTooLargeError(`GitHub file exceeds ${maxBytes} bytes: ${path}`);
  }

  const bytes = Buffer.from(await res.arrayBuffer());

  // Fallback for a response with no (or a non-numeric) Content-Length: the
  // check above never ran, so enforce the cap here instead. Deliberately the
  // fallback, not the primary path — it only rejects AFTER the full body is
  // already buffered.
  if (bytes.length > maxBytes) {
    throw new AssetTooLargeError(`GitHub file exceeds ${maxBytes} bytes: ${path}`);
  }

  return bytes;
}

/** Thrown by the `put*Contents` functions on a 409/422 — either a stale sha
 * (JSON re-save race) or, for a brand-new binary PUT sent with no sha at
 * all, "this path already exists". Subclassing `Error` (rather than a plain
 * throw) lets callers that care — image commits retrying as an update —
 * distinguish this from any other GitHub API failure via `instanceof`. */
export class GithubConflictError extends Error {}

const TEXT_CONFLICT_MESSAGE =
  'Файл изменился в репозитории с момента открытия формы — обновите страницу и попробуйте снова.';
// Distinct from the JSON message above: an image conflict isn't a stale
// *form* (there's no image form to reload) — it means commitImage's own
// sha-fetch-and-retry (see content-service.ts) already failed once, so
// there's nothing more this call site can do about it except ask for
// another publish attempt.
const BINARY_CONFLICT_MESSAGE = 'Конфликт версий в репозитории — попробуйте опубликовать ещё раз';

async function putContents(
  owner: string,
  repo: string,
  path: string,
  branch: string,
  pat: string,
  base64Content: string,
  previousSha: string | undefined,
  commitMessage: string,
  conflictMessage: string,
): Promise<void> {
  const url = contentsUrl(owner, repo, path);
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': USER_AGENT,
      Authorization: `Bearer ${pat}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      message: commitMessage,
      content: base64Content,
      sha: previousSha,
      branch,
    }),
  });
  noteRateLimit(res, `запись ${path}`);

  if (!res.ok) {
    if (res.status === 409 || res.status === 422) {
      throw new GithubConflictError(conflictMessage);
    }
    throw new Error(`GitHub API error writing ${path}: ${res.status} ${res.statusText}`);
  }
}

export async function putFileContents(
  owner: string,
  repo: string,
  path: string,
  branch: string,
  pat: string,
  newContent: string,
  previousSha: string | undefined,
  commitMessage: string,
): Promise<void> {
  return putContents(
    owner,
    repo,
    path,
    branch,
    pat,
    Buffer.from(newContent, 'utf-8').toString('base64'),
    previousSha,
    commitMessage,
    TEXT_CONFLICT_MESSAGE,
  );
}

export interface DirectoryEntry {
  name: string;
  path: string;
  sha: string;
}

/**
 * Lists the files (not subdirectories) directly inside `dir` at `branch`.
 *
 * WHY FILTER OUT NON-FILE ENTRIES. The Contents API returns everything at
 * that path level — files, subdirectories, and (rarely) submodules/symlinks
 * — tagged with a `type` field. The catalog UI this feeds only ever lists
 * and deletes individual content files, so a subdirectory entry here would
 * be either dead weight the caller has to filter itself or, worse, something
 * a caller mistakenly tries to delete as if it were a file.
 *
 * WHY 404 → []. A content directory that doesn't exist yet (a fresh site,
 * or a kind with no entries yet) isn't an error condition for a listing —
 * it's simply "nothing there", exactly like an empty array would represent.
 *
 * WHY THE ARRAY GUARD. The Contents API answers with an OBJECT, not an array,
 * when the path names a FILE rather than a directory — an `entries.dir`
 * contract pointed at `src/content/products.json`, say. `body.filter` then
 * threw a raw `TypeError: body.filter is not a function`, which reaches the
 * client as a 500 with nothing in it about what is actually misconfigured.
 * The path is never client-supplied (invariant 4), so this is a contract
 * mistake in the site's own `content.schema.json` — and it deserves to say so.
 *
 * CEILING (undocumented until now, §5.3). The Contents API returns AT MOST
 * 1000 entries for a directory and gives no flag, no `Link` header and no
 * error when it truncates — a catalog with more files than that would simply
 * lose the tail, silently, and the portal would offer to delete/edit a
 * listing that isn't the whole directory. Nothing here can page around it
 * (paging a directory listing needs the Git Trees API, a different endpoint
 * with a different shape), so the honest move is to say so out loud in the
 * log the moment the ceiling is touched.
 */
const CONTENTS_API_DIR_LIMIT = 1000;
export async function listDirectory(
  owner: string,
  repo: string,
  dir: string,
  branch: string,
  pat: string,
): Promise<DirectoryEntry[]> {
  const url = `${contentsUrl(owner, repo, dir)}?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': USER_AGENT,
      Authorization: `Bearer ${pat}`,
    },
  });
  noteRateLimit(res, `листинг ${dir}`);

  if (res.status === 404) {
    return [];
  }
  if (!res.ok) {
    throw new Error(`GitHub API error listing ${dir}: ${res.status} ${res.statusText}`);
  }

  const body = (await res.json()) as unknown;
  if (!Array.isArray(body)) {
    throw new Error(
      `GitHub: путь ${dir} — не каталог, а файл. Проверьте \`dir\` в content.schema.json сайта.`,
    );
  }

  const entries = body as Array<{ name: string; path: string; sha: string; type: string }>;
  if (entries.length >= CONTENTS_API_DIR_LIMIT) {
    console.warn(
      `GitHub Contents API отдал ${entries.length} записей для ${dir} — это его потолок ` +
        `(${CONTENTS_API_DIR_LIMIT}); листинг, скорее всего, УСЕЧЁН, и часть файлов каталога ` +
        'портал не видит. Разбирать такой каталог надо через Git Trees API.',
    );
  }

  return entries
    .filter((entry) => entry.type === 'file')
    .map((entry) => ({ name: entry.name, path: entry.path, sha: entry.sha }));
}

// Deliberately distinct wording from `TEXT_CONFLICT_MESSAGE` /
// `BINARY_CONFLICT_MESSAGE`: those describe a stale *edit* form to reload,
// but a delete conflict means the catalog listing itself is stale (the file
// was already changed or removed since the list was fetched) — so the
// caller needs to re-list, not re-open a form.
const DELETE_CONFLICT_MESSAGE =
  'Конфликт версий в репозитории — обновите список и попробуйте ещё раз';

/**
 * Deletes a file from the repository via the Contents API.
 *
 * Mirrors `putContents`'s shape (same headers/auth/base URL, same
 * 409/422 → `GithubConflictError` handling) but with `method: 'DELETE'`
 * and no `content` field in the body — the Contents API DELETE endpoint
 * takes `message`, `sha`, and `branch` only.
 */
export async function deleteFileContents(
  owner: string,
  repo: string,
  path: string,
  branch: string,
  pat: string,
  sha: string,
  message: string,
): Promise<void> {
  const url = contentsUrl(owner, repo, path);
  const res = await fetch(url, {
    method: 'DELETE',
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': USER_AGENT,
      Authorization: `Bearer ${pat}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ message, sha, branch }),
  });
  noteRateLimit(res, `удаление ${path}`);

  if (!res.ok) {
    if (res.status === 409 || res.status === 422) {
      throw new GithubConflictError(DELETE_CONFLICT_MESSAGE);
    }
    throw new Error(`GitHub API error deleting ${path}: ${res.status} ${res.statusText}`);
  }
}

/** Same as `putFileContents`, but for binary content (images): `bytes` is
 * base64-encoded directly instead of being round-tripped through a utf-8
 * string first, which would corrupt any byte sequence that isn't valid
 * utf-8. `previousSha` is normally omitted (a freshly-generated upload uuid
 * never collides with an existing path) — pass it only when retrying after a
 * `GithubConflictError`. A conflict here gets its own (non-"form") message —
 * see `BINARY_CONFLICT_MESSAGE`. */
export async function putBinaryFileContents(
  owner: string,
  repo: string,
  path: string,
  branch: string,
  pat: string,
  bytes: Buffer,
  previousSha: string | undefined,
  commitMessage: string,
): Promise<void> {
  return putContents(
    owner,
    repo,
    path,
    branch,
    pat,
    bytes.toString('base64'),
    previousSha,
    commitMessage,
    BINARY_CONFLICT_MESSAGE,
  );
}
