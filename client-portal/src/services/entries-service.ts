/**
 * File-backed "entries" collections — CRUD over one Markdown file per item
 * (e.g. catalog products under `src/content/products/<slug>.md` — `.mdx` is
 * deliberately NOT accepted, see `ALLOWED_EXTS`: an MDX body executes
 * arbitrary JSX/JS at build time, and this service's body is plain
 * client-submitted text with no sanitizer for that), each file holding a
 * frontmatter object (validated against the collection's `itemSchema`, the
 * same machinery content-service.ts uses for its JSON `collections`) plus
 * an optional Markdown body below the `---` fence. Declared per-collection
 * in `content.schema.json`'s `entries` map (`ContentSchemaDocument.entries`
 * in content-service.ts) — a distinct namespace from `collections`, which
 * is always a single JSON file holding an array or a singleton object,
 * never a directory of individually addressable files.
 */
import matter from 'gray-matter';
import { mapLimit } from '../lib/map-limit.js';
import {
  getFileContents,
  putFileContents,
  deleteFileContents,
  listDirectory,
  withContentRoot,
  GithubNotFoundError,
  GithubConflictError,
  type DirectoryEntry,
} from '../lib/github-content.js';
import { decrypt } from '../lib/crypto.js';
import { readUpload, deleteUpload } from './upload-service.js';
import { uniqueSlug } from '../lib/translit.js';
import type { PortalClient } from './client-service.js';
import {
  fetchContentSchema,
  validateCollectionValue,
  formatValidationSummary,
  resolveUploadTarget,
  rewriteUploadPaths,
  collectUploadNames,
  commitImage,
  ImageMissingError,
  InvalidContractError,
  type ContentSchemaDocument,
  type EntriesContract,
  type FieldError,
} from './content-service.js';

// Re-exported (not redefined) — M1 (deep-hunt) made content-service.ts's
// OWN `validateCollectionValue` throw this same class (a ReDoS-vector
// `pattern` in `content.schema.json`), and `writeEntry` below calls that
// function. If this module defined its own separate `InvalidContractError`
// class, an `instanceof` check against THIS module's export would silently
// fail to match an error content-service.ts actually threw — see
// content-service.ts's own doc comment on the class for the full reasoning.
export { InvalidContractError } from './content-service.js';

export interface EntrySummary {
  slug: string;
  frontmatter: Record<string, unknown>;
  hasBody: boolean;
  sha: string;
}

export interface EntryDetail extends EntrySummary {
  body: string;
}

/**
 * Thrown when an entry doesn't exist — whether because the slug never
 * matched a file on GitHub, or (see `isValidSlug`) because it could never
 * have addressed one to begin with (wrong shape, `..` segments, etc). The
 * two cases are deliberately collapsed into one message: telling them apart
 * would only confirm to whoever is probing slugs that `../../secrets` was
 * at least a well-formed attempt.
 */
export class NotFoundError extends Error {
  constructor(message = 'Запись не найдена') {
    super(message);
    this.name = 'NotFoundError';
  }
}

/**
 * Thrown by `writeEntry` when the frontmatter fails schema validation or the
 * body exceeds the size cap. Mirrors `ContentValidationError`'s shape
 * (`{ fields }`) so route layers can reuse the same `{ code: 'VALIDATION',
 * fields }` response mapping content-service.ts's callers already use.
 */
export class EntryValidationError extends Error {
  readonly fields: FieldError[];

  constructor(fields: FieldError[]) {
    super(formatValidationSummary(fields.length));
    this.name = 'EntryValidationError';
    this.fields = fields;
  }
}

/** Hard cap on a markdown body's size — Buffer byte length (not JS string
 *  `.length`, which counts UTF-16 code units and would undercount multibyte
 *  Cyrillic/emoji content), matching the wording of the field error below. */
export const MAX_BODY_BYTES = 65536;

/** F-7 conflict message: an update whose `expectedSha` doesn't match the
 *  file's actual current sha. Distinct wording from content-service.ts's
 *  `TEXT_CONFLICT_MESSAGE` isn't warranted — it's the same situation (a
 *  stale edit form). */
const STALE_ENTRY_MESSAGE =
  'Файл изменился в репозитории с момента открытия формы — обновите страницу и попробуйте снова.';

// `assertValidContract` (R-4, below) throws `InvalidContractError`
// (imported/re-exported above) when `content.schema.json`'s
// `entries[collection]` names a `dir`/`ext` this module refuses to act on —
// a distinct class from a plain `Error` so a route layer can map it to an
// honest 4xx ("this client's repo config is broken") instead of the 502
// bare `Error` falls through to (the code every OTHER unexpected failure in
// this file maps to, which would misleadingly blame GitHub/the network for
// what is actually a bad content.schema.json).

/**
 * `slug` addresses a file at `${contract.dir}/${slug}${contract.ext}` —
 * this is the ONLY thing standing between a slug and a path-traversal
 * commit/read/delete outside `contract.dir` (a `../../.github/workflows`
 * style slug). Anchored, no wildcard length, matches `translit.ts`'s
 * `slugify`/`uniqueSlug` output exactly, so anything those two functions
 * can produce always passes and anything else is refused before a single
 * network call is made.
 */
const SLUG_RE = /^[a-z0-9-]{1,64}$/;

function isValidSlug(slug: string): boolean {
  return SLUG_RE.test(slug);
}

function entryPath(contract: EntriesContract, slug: string): string {
  return `${contract.dir}/${slug}${contract.ext}`;
}

/**
 * The `entries` contract for `collection`, or null if it isn't declared as
 * an entries-kind collection at all — including when `collection` names a
 * `collections`-kind (single-JSON-file) collection instead. `entries` and
 * `collections` are separate namespaces in content.schema.json; a name
 * existing in one says nothing about the other, and this never looks at
 * `schemaDoc.collections`. `Object.hasOwn` (not `in`/bracket access) so a
 * collection name equal to an `Object.prototype` member (`constructor`,
 * `toString`, …) can't resolve to inherited junk instead of `undefined` —
 * same class of guard `publishCollection` already applies to `collections`.
 */
export function getEntriesContract(
  schemaDoc: ContentSchemaDocument,
  collection: string,
): EntriesContract | null {
  const entries = schemaDoc.entries;
  if (!entries || !Object.hasOwn(entries, collection)) return null;
  return entries[collection] ?? null;
}

/**
 * `contract.dir`/`contract.ext` come from content.schema.json — a file
 * inside the CLIENT's own repository, not portal config. That makes it
 * attacker-influenced input, same trust level as any other repository
 * content (a compromised GitHub account, a hand-edited file, a bug in
 * whatever generated it): NOT "server-controlled" in the trusted sense.
 * `entryPath` builds `${dir}/${slug}${ext}` and every read/write/delete/list
 * in this file uses that path directly — an unvalidated `dir` of
 * `.github/workflows` or an `ext` of `.yml` would point every one of those
 * operations at a target this feature has no business touching. Checked
 * once, immediately after the contract is resolved, before any further
 * GitHub call (the schema fetch that produced the contract has already
 * happened by then — there's no way around that one).
 */
const ENTRIES_DIR_RE = /^src\/content\/[a-z0-9-]+(\/[a-z0-9-]+)?$/;
// `.mdx` is deliberately absent — an entries body is plain client-submitted
// markdown text with no sanitizer; MDX compiles that text as JSX/JS at
// build time, which turns an editable body into an arbitrary-code-at-build
// vector. Wave C may reintroduce `.mdx` deliberately, with a body sanitizer
// to match — not by just adding the extension back here.
const ALLOWED_EXTS = new Set(['.md']);

function assertValidContract(contract: EntriesContract): void {
  if (!ENTRIES_DIR_RE.test(contract.dir) || !ALLOWED_EXTS.has(contract.ext)) {
    throw new InvalidContractError();
  }
}

/**
 * Parses one file's raw content into frontmatter + body.
 *
 * TWO fixes live here, both from review:
 *
 * NO SHARED CACHE (F-3). `matter(content)` without an options argument hits
 * gray-matter's own module-level cache keyed by the raw string — two calls
 * with identical content return the SAME `data` object, so a caller that
 * mutates one entry's frontmatter (e.g. building a form-edit copy) would
 * silently corrupt every other in-flight read of the same file content,
 * across requests and clients, for the lifetime of this multi-tenant
 * process. Passing a (truthy) options object — `{}` — disables that cache.
 *
 * DEFENSIVE CLONE. Even with the cache disabled, `structuredClone` on the
 * returned `data` means nothing this module hands to a caller can ever be
 * the literal object gray-matter's parser produced — cheap insurance
 * against a future gray-matter version reintroducing sharing, or against
 * two call sites here accidentally reusing one `ParsedMarkdown` value.
 */
interface ParsedMarkdown {
  frontmatter: Record<string, unknown>;
  body: string;
}

function parseMarkdown(content: string): ParsedMarkdown {
  // gray-matter dynamically selects an engine from the token after the opening
  // fence. Its built-in `js`/`javascript` engine evaluates the frontmatter,
  // which turns a repository-controlled `---js` file into code execution in
  // this multi-tenant portal process. Entries are YAML by contract: reject any
  // language-qualified fence before handing bytes to gray-matter. Supplying a
  // truthy options object still disables gray-matter's shared object cache.
  const firstLine = content.split(/\r?\n/, 1)[0]?.trimEnd() ?? '';
  if (firstLine !== '---' && firstLine.startsWith('---')) {
    throw new InvalidContractError('Frontmatter записей должно быть в формате YAML');
  }
  const parsed = matter(content, { language: 'yaml' });
  return {
    frontmatter: structuredClone(parsed.data) as Record<string, unknown>,
    body: parsed.content,
  };
}

function hasBody(body: string): boolean {
  return body.trim() !== '';
}

const LISTING_TTL_MS = 30_000;
const LISTING_CONCURRENCY = 6;
const listingCache = new Map<string, { at: number; data: EntrySummary[] }>();

function listingCacheKey(clientId: string, collection: string): string {
  return `${clientId}:${collection}`;
}

/** For tests: drop the memoised listing so a fresh fetch runs — same escape
 *  hatch as site-pages-service's `clearSitePagesCache`. */
export function clearEntriesListingCache(): void {
  listingCache.clear();
}

/**
 * `listDirectory` returns `DirectoryEntry[]` — but if `dir` ever pointed at
 * a FILE instead of a directory, GitHub's Contents API responds with a
 * single object, not an array, and `listDirectory`'s own `.filter` throws a
 * raw TypeError before it can return anything at all (Task 5 review
 * finding). `dir` is validated by `assertValidContract` before this ever
 * runs (`src/content/**` only), which rules out the obviously-hostile
 * cases, but a directory-turned-file WITHIN that allowlist (e.g. someone
 * committed a plain file at `src/content/products`) still reaches here.
 * Catching it turns an opaque TypeError into an addressed, readable error
 * instead of an unhandled crash reaching the route layer.
 *
 * ALSO NOTE: GitHub's Contents API caps a single directory listing at 1000
 * entries with no error, no truncation flag, nothing — items past the
 * limit are just silently absent from the response. A catalog that grows
 * past that would see `listEntries` quietly stop showing its oldest (or
 * some arbitrary subset of) entries rather than fail loudly. Out of scope
 * for this fix (the Contents API has no pagination for directory listings;
 * only the Git Trees API does, and switching to it is a bigger change) —
 * flagged here so it isn't mistaken for "handled."
 */
async function listDirectorySafe(
  owner: string,
  repo: string,
  dir: string,
  branch: string,
  pat: string,
): Promise<DirectoryEntry[]> {
  try {
    const entries = await listDirectory(owner, repo, dir, branch, pat);
    if (!Array.isArray(entries)) {
      throw new Error(`GitHub вернул не список файлов для ${dir}`);
    }
    return entries;
  } catch (err) {
    if (err instanceof TypeError) {
      throw new Error(
        `Не удалось получить список записей — ${dir} не похож на папку в репозитории`,
      );
    }
    throw err;
  }
}

/**
 * Every entry in `collection`, parsed (frontmatter + whether it has a body)
 * — memoised per client+collection for `LISTING_TTL_MS` so switching
 * between screens (or `writeEntry`'s own slug-collision check, see below)
 * doesn't re-list and re-fetch every file on every render. `now` is
 * injectable for tests, same pattern as `fetchSitePages`.
 */
export async function listEntries(
  client: PortalClient,
  encryptionKey: string,
  collection: string,
  now: number = Date.now(),
): Promise<EntrySummary[]> {
  const cacheKey = listingCacheKey(client.id, collection);
  const cached = listingCache.get(cacheKey);
  if (cached && now - cached.at < LISTING_TTL_MS) return cached.data;

  const schemaDoc = await fetchContentSchema(client, encryptionKey);
  const contract = getEntriesContract(schemaDoc, collection);
  if (!contract) throw new Error(`Неизвестная коллекция: ${collection}`);
  assertValidContract(contract);

  const pat = decrypt(client.githubPatEncrypted, encryptionKey);
  // `contract.dir` — site-root-относительный; contentRoot клиента (монорепо,
  // CMS-F1) добавляется здесь. Пути в возвращённых DirectoryEntry при этом
  // уже repo-абсолютные — per-file GET ниже использует их как есть.
  const dirEntries = await listDirectorySafe(
    client.repoOwner,
    client.repoName,
    withContentRoot(client.contentRoot, contract.dir),
    client.branch,
    pat,
  );
  // Only files whose name-minus-extension is itself a valid slug are listed
  // — a file that isn't (committed by hand, or a naming convention change)
  // would otherwise appear as a row that 404s the moment the client clicks
  // it (`readEntry`/`writeEntry`/`deleteEntry` all reject it via
  // `isValidSlug` before ever addressing GitHub). Filtering it out of the
  // listing instead is the same "never show a link into a hole" stance
  // `buildCategoryOptions` and `groupEntries` take on the frontend for an
  // orphaned category reference.
  const files = dirEntries
    .filter((e) => e.name.endsWith(contract.ext))
    .filter((e) => isValidSlug(e.name.slice(0, e.name.length - contract.ext.length)));

  // Bounded concurrency (F-6): an unbounded `Promise.all` over every file in
  // the directory fires one GET per entry all at once — fine for a handful
  // of products, a burst GitHub may rate-limit or the process may struggle
  // with for a large catalog. `site-pages-service` caps its own per-page
  // fetch fan-out at 6 for the same reason; mirrored here.
  const summaries = await mapLimit(
    files,
    LISTING_CONCURRENCY,
    async (entry): Promise<EntrySummary> => {
      const { content } = await getFileContents(
        client.repoOwner,
        client.repoName,
        entry.path,
        client.branch,
        pat,
      );
      const { frontmatter, body } = parseMarkdown(content);
      const slug = entry.name.slice(0, entry.name.length - contract.ext.length);
      return {
        slug,
        frontmatter,
        hasBody: hasBody(body),
        // From the directory listing itself, not re-derived from the file
        // GET above — `deleteEntry` addresses a file by exactly this value,
        // so the listing is the single source of truth for it.
        sha: entry.sha,
      };
    },
  );

  listingCache.set(cacheKey, { at: now, data: summaries });
  return summaries;
}

/** One entry's frontmatter + body. `slug` must already be
 *  `^[a-z0-9-]{1,64}$` — checked BEFORE any network call, so a malformed
 *  slug (`../evil`, empty, too long) never reaches GitHub at all and simply
 *  reports "not found", the same as a well-formed slug with no file behind
 *  it. */
export async function readEntry(
  client: PortalClient,
  encryptionKey: string,
  collection: string,
  slug: string,
): Promise<EntryDetail> {
  if (!isValidSlug(slug)) throw new NotFoundError();

  const schemaDoc = await fetchContentSchema(client, encryptionKey);
  const contract = getEntriesContract(schemaDoc, collection);
  if (!contract) throw new Error(`Неизвестная коллекция: ${collection}`);
  assertValidContract(contract);

  const pat = decrypt(client.githubPatEncrypted, encryptionKey);
  const path = withContentRoot(client.contentRoot, entryPath(contract, slug));

  let content: string;
  let sha: string;
  try {
    ({ content, sha } = await getFileContents(
      client.repoOwner,
      client.repoName,
      path,
      client.branch,
      pat,
    ));
  } catch (err) {
    if (err instanceof GithubNotFoundError) throw new NotFoundError();
    throw err;
  }

  const { frontmatter, body } = parseMarkdown(content);
  return {
    slug,
    frontmatter,
    hasBody: hasBody(body),
    sha,
    body,
  };
}

/**
 * Creates (`slug === null`) or updates (`slug` given) one entry.
 *
 * ORDER OF OPERATIONS, and why: slug-shape check, then frontmatter/body
 * validation, ALL before any GitHub call — an invalid draft must never
 * partially commit. For an update, the target file is fetched next (F-7:
 * must exist; `expectedSha`, if given, must match its real current sha) —
 * still before any WRITE. Uploads (`fd-upload://` references in
 * `frontmatter`) are read from local disk and committed to the repo next,
 * same fd-upload machinery `publishCollection` uses (see content-service.ts:
 * `collectUploadNames`/`commitImage`/`rewriteUploadPaths`), so a missing
 * upload aborts before the entry file itself is ever written. The entry
 * file (frontmatter + body, serialised via gray-matter) is committed last.
 */
/**
 * Черновик: выкидываем поля, заполненные ПУСТОЙ СТРОКОЙ (CMS-F27).
 *
 * Форма товара — управляемая: она инициализирует каждое поле пустой строкой и
 * шлёт объект целиком, поэтому незаполненное поле приезжает не отсутствующим,
 * а `""`. Для валидации портала это уже неважно (черновику пустота прощается),
 * но `""` при этом ЛОЖИТСЯ В РЕПОЗИТОРИЙ — и его видит сборка сайта. Схема
 * коллекции Astro в ветке черновика делает поля необязательными
 * (`productSchema.partial()`), но тип-то остаётся: `z.string().min(1)`
 * отвергает пустую строку ровно так же, как отсутствующее значение принимает.
 * Итог на живом прогоне: черновик сохранялся, а следующая сборка падала с
 * `InvalidContentEntryDataError` — и, по уроку CMS-F16, блокировала ВСЕ
 * последующие публикации, пока запись не уберут.
 *
 * Поэтому «не заполнено» записывается как ОТСУТСТВИЕ ключа, а не как пустая
 * строка: тогда и портал, и `partial()`-схема сайта видят одно и то же.
 *
 * Только для черновика и только для строк: `false`, `0` и `[]` — осмысленные
 * значения, их трогать нельзя. Верхний уровень — там, где `partial()` и
 * работает; вложенные пустые строки остаются на совести послабления в
 * `validateCollectionValue`.
 */
function dropBlankFieldsForDraft(frontmatter: Record<string, unknown>): Record<string, unknown> {
  if (frontmatter['draft'] !== true) return frontmatter;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(frontmatter)) {
    if (typeof value === 'string' && value.trim() === '') continue;
    out[key] = value;
  }
  return out;
}

export async function writeEntry(
  client: PortalClient,
  encryptionKey: string,
  collection: string,
  slug: string | null,
  frontmatter: Record<string, unknown>,
  body: string,
  expectedSha?: string,
): Promise<{ slug: string }> {
  if (slug !== null && !isValidSlug(slug)) throw new NotFoundError();

  const schemaDoc = await fetchContentSchema(client, encryptionKey);
  const contract = getEntriesContract(schemaDoc, collection);
  if (!contract) throw new Error(`Неизвестная коллекция: ${collection}`);
  assertValidContract(contract);

  // Reuses `validateCollectionValue` with kind `'singleton'`: a frontmatter
  // object is exactly "one item", so this gets ajv schema errors (RU,
  // field-pointed), the present-but-blank-required-field check, and the
  // `</` markup reject over `frontmatter` — all for free, none of it
  // duplicated here. Deliberately NOT run over `body`: `</` is allowed in
  // Markdown body text (see brief) — only frontmatter strings are checked.
  //
  // QA-9 (deep-hunt cheap fix): `frontmatter.draft === true` skips the
  // "missing required field" checks (see `validateCollectionValue`'s
  // `skipRequired` doc comment) — a draft is explicitly "not finished yet,
  // fill in the rest later, never built while draft" (astro-starter's own
  // build never sees a draft entry), so demanding every required field be
  // present defeats the whole point of being able to save one at all.
  // Publishing (`draft: false` or absent) still gets the full check.
  // CMS-F27: чистим ДО валидации и до записи — дальше по функции работаем
  // только с `entryFields`, потому что именно они уедут в репозиторий
  // (см. `dropBlankFieldsForDraft`).
  const entryFields = dropBlankFieldsForDraft(frontmatter);

  const fieldErrors: FieldError[] = [];
  const entryFieldsValidation = validateCollectionValue(
    contract.itemSchema,
    'singleton',
    entryFields,
    entryFields['draft'] === true,
  );
  if (!entryFieldsValidation.ok) fieldErrors.push(...entryFieldsValidation.errors);

  // R-2: an EMPTY frontmatter object serialises to a file with NO `---`
  // fence at all — gray-matter's `stringify` only emits the fence when the
  // dumped YAML is something other than `{}` (verified: `matter.stringify({
  // content }, {})` produces just `content` back, unfenced). If `body`
  // then opens with its own `---` fence, `readEntry`/`listEntries` would
  // parse THAT as the frontmatter — the same class of injection F-1 closed,
  // reopened through an empty object instead of a non-empty one. Every real
  // contract today has at least one required field (unreachable there), but
  // this service is generic — a hypothetical schema with none would hit it.
  // Rejecting outright (rather than e.g. force-emitting a fence for `{}`) is
  // simpler and more honest: an entry with literally no frontmatter fields
  // isn't a useful record regardless of the injection angle. Checked on
  // `frontmatter`, not `finalFrontmatter` (computed later, after fd-upload
  // rewriting) — rewriting only replaces existing leaf string values, it
  // can never add or remove top-level keys, so emptiness is identical
  // either way, and checking here keeps it before the update-existence
  // fetch, upload commits, or any write.
  if (Object.keys(entryFields).length === 0) {
    fieldErrors.push({ path: '', message: 'Запись должна содержать хотя бы одно поле' });
  }

  const bodyBytes = Buffer.byteLength(body ?? '', 'utf-8');
  if (bodyBytes > MAX_BODY_BYTES) {
    fieldErrors.push({ path: '/body', message: `не больше ${MAX_BODY_BYTES} байт` });
  }

  if (fieldErrors.length) throw new EntryValidationError(fieldErrors);

  const pat = decrypt(client.githubPatEncrypted, encryptionKey);

  let targetSlug: string;
  // The sha actually PUT with: `undefined` for a create (GitHub creates
  // fresh), and for an update ALWAYS the real current sha fetched from
  // GitHub just below — never taken on faith from the caller. `expectedSha`
  // is only ever compared against it (F-7).
  let currentSha: string | undefined;

  if (slug === null) {
    // F-8: bypass the listing cache for this collision check rather than
    // reusing whatever `listEntries` last cached. Two near-simultaneous
    // creates reading the same stale "doesn't exist yet" snapshot would
    // both pick the same slug — the write itself still can't silently
    // collide (GitHub rejects a create at a path that already exists), but
    // the caller would see a confusing conflict instead of just getting the
    // next free slug. Forcing a fresh listing costs one extra request per
    // create, not per read.
    listingCache.delete(listingCacheKey(client.id, collection));
    const existing = await listEntries(client, encryptionKey, collection);
    const existingSlugs = new Set(existing.map((e) => e.slug));
    const title = typeof entryFields['title'] === 'string' ? (entryFields['title'] as string) : '';
    targetSlug = uniqueSlug(title, existingSlugs);
  } else {
    targetSlug = slug;
    // F-7: an update must reference a file that actually exists. Without
    // this check a caller passing any well-formed slug would silently
    // CREATE a new entry instead of failing loudly, and `expectedSha` — the
    // optimistic-concurrency token from a prior read — would never be
    // checked against anything real.
    try {
      const current = await getFileContents(
        client.repoOwner,
        client.repoName,
        withContentRoot(client.contentRoot, entryPath(contract, slug)),
        client.branch,
        pat,
      );
      currentSha = current.sha;
    } catch (err) {
      if (err instanceof GithubNotFoundError) throw new NotFoundError();
      throw err;
    }
    if (expectedSha !== undefined && expectedSha !== currentSha) {
      throw new GithubConflictError(STALE_ENTRY_MESSAGE);
    }
  }

  const uploadNames: string[] = [];
  collectUploadNames(entryFields, uploadNames, new Set());

  // Read every referenced upload from disk BEFORE committing anything, same
  // as publishCollection: one missing file must abort with zero writes, not
  // a half-applied entry (image committed, frontmatter not, or vice versa).
  const uploadBytes = new Map<string, Buffer>();
  for (const name of uploadNames) {
    const bytes = readUpload(client.id, name);
    if (bytes === null) throw new ImageMissingError();
    uploadBytes.set(name, bytes);
  }

  const uploads = resolveUploadTarget(schemaDoc);
  for (const name of uploadNames) {
    await commitImage(client, pat, uploads.dir, name, uploadBytes.get(name)!);
  }

  const pathFor = new Map(uploadNames.map((name) => [name, `${uploads.valuePrefix}${name}`]));
  const finalFrontmatter =
    uploadNames.length === 0
      ? entryFields
      : (rewriteUploadPaths(entryFields, pathFor) as Record<string, unknown>);

  // F-1 — CRITICAL: `{ content: body ?? '' }`, NOT the bare string, is load
  // bearing. gray-matter's `stringify(file, data)` — when `file` is a
  // string — re-PARSES it looking for ITS OWN frontmatter fence and MERGES
  // whatever it finds into `data` before writing (confirmed end-to-end: a
  // body opening with `---\ndescription: evil\n---\n` puts `description`
  // straight into the committed frontmatter, having skipped ajv,
  // additionalProperties, the blank-required check and the `</` reject —
  // ALL of which ran above, but against the ORIGINAL `finalFrontmatter`,
  // never against whatever the body happened to smuggle in). Passing
  // `{ content }` instead skips that re-parse (gray-matter's stringify.js
  // uses `file.content` verbatim as the trailing text) — the body is always
  // opaque text here, never a second frontmatter source, whatever shape it
  // has.
  const fileContent = matter.stringify({ content: body ?? '' }, finalFrontmatter);
  const path = withContentRoot(client.contentRoot, entryPath(contract, targetSlug));

  try {
    await putFileContents(
      client.repoOwner,
      client.repoName,
      path,
      client.branch,
      pat,
      fileContent,
      currentSha,
      slug === null
        ? `content: add ${collection} entry via CMS portal`
        : `content: update ${collection} entry via CMS portal`,
    );
  } catch (err) {
    // F-4: a conflict here means the listing this write was planned against
    // is already stale — drop it so the very next `listEntries` re-fetches
    // instead of serving the same stale snapshot for up to LISTING_TTL_MS
    // more, which would make "refresh the list and try again" not actually
    // work for up to 30s.
    if (err instanceof GithubConflictError) {
      listingCache.delete(listingCacheKey(client.id, collection));
    }
    throw err;
  }

  listingCache.delete(listingCacheKey(client.id, collection));

  // Best-effort cleanup, same reasoning as publishCollection: the entry is
  // already committed at this point, a stray leftover upload file is a
  // minor disk-space nit for the next GC sweep, not a failure to report.
  for (const name of uploadNames) {
    try {
      deleteUpload(client.id, name);
    } catch (err) {
      console.warn(`Не удалось удалить загруженный файл ${name} после сохранения записи:`, err);
    }
  }

  return { slug: targetSlug };
}

/**
 * Deletes one entry. The sha DELETE requires comes from the (possibly
 * cached) listing, not a fresh per-file fetch — `listEntries` already
 * carries it for exactly this reason.
 *
 * `expectedSha` (§5.3, необязательный) — версия, КОТОРУЮ ВИДЕЛ удаляющий.
 * Контракт Task 8 её не требовал сознательно: удаление адресует файл слугом, и
 * пока листинг свеж, sha из него и есть текущая версия. Но между открытием
 * формы и нажатием «Удалить» листинг мог обновиться (свой же refreshList,
 * чужая правка, истёкший 30-секундный кэш) — и тогда удалялась версия, которой
 * удаляющий не видел, молча. Расхождение теперь превращается в тот же
 * `GithubConflictError`, что и конфликт самого GitHub: клиент получает
 * «Запись изменена в другом месте» и обновляет список. Параметр остаётся
 * НЕОБЯЗАТЕЛЬНЫМ — старый клиент (и старый вызов без sha) работает как раньше.
 */
export async function deleteEntry(
  client: PortalClient,
  encryptionKey: string,
  collection: string,
  slug: string,
  expectedSha?: string,
): Promise<void> {
  if (!isValidSlug(slug)) throw new NotFoundError();

  const schemaDoc = await fetchContentSchema(client, encryptionKey);
  const contract = getEntriesContract(schemaDoc, collection);
  if (!contract) throw new Error(`Неизвестная коллекция: ${collection}`);
  assertValidContract(contract);

  const entries = await listEntries(client, encryptionKey, collection);
  const found = entries.find((e) => e.slug === slug);
  if (!found) throw new NotFoundError();

  // Клиент назвал версию, а листинг знает другую — значит запись изменилась
  // после того, как удаляющий её видел. Сбрасываем листинг (он уже врал этому
  // клиенту) и отдаём тот же конфликт, что пришёл бы от GitHub.
  if (expectedSha !== undefined && expectedSha !== found.sha) {
    listingCache.delete(listingCacheKey(client.id, collection));
    throw new GithubConflictError('Запись изменена в другом месте — обновите список');
  }

  const pat = decrypt(client.githubPatEncrypted, encryptionKey);
  const path = withContentRoot(client.contentRoot, entryPath(contract, slug));

  try {
    await deleteFileContents(
      client.repoOwner,
      client.repoName,
      path,
      client.branch,
      pat,
      found.sha,
      `content: delete ${collection} entry via CMS portal`,
    );
  } catch (err) {
    // F-4: same reasoning as writeEntry's catch — a conflict means the
    // listing this delete was planned against is stale.
    if (err instanceof GithubConflictError) {
      listingCache.delete(listingCacheKey(client.id, collection));
    }
    throw err;
  }

  listingCache.delete(listingCacheKey(client.id, collection));
}
