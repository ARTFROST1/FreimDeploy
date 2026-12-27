// astro-starter's generator emits JSON Schema draft 2020-12 (Zod v4
// `z.toJSONSchema` stamps `$schema` on every itemSchema) — the base Ajv
// export only knows draft-07 and dies compiling it.
import Ajv2020, { type ErrorObject } from 'ajv/dist/2020.js';
import safeRegex from 'safe-regex';
import { eq, and, sql } from 'drizzle-orm';
import type { DbClient } from '../db/client.js';
import { portalDrafts } from '../db/schema.js';
import {
  getFileContents,
  putFileContents,
  putBinaryFileContents,
  withContentRoot,
  GithubConflictError,
} from '../lib/github-content.js';
import { decrypt } from '../lib/crypto.js';
import { readUpload, deleteUpload } from './upload-service.js';
import type { PortalClient } from './client-service.js';

const ajv = new Ajv2020({ allErrors: true });
// `image` is a Wave-2 addition to the generated content.schema.json (the
// astro-starter side stamps `format: 'image'` on path fields via
// `z.string().meta({ format: 'image' })` — see showcaseSlideSchema). Ajv's
// core (no ajv-formats plugin here) throws in strict mode on any `format`
// value it doesn't recognize, which would otherwise turn "add an image
// field to a schema" into "publishing every collection in that schema.json
// throws" — register it as a no-op validator (path shape is already
// enforced by readUpload/the upload route, not by JSON Schema).
//
// CROSS-REPO COUPLING: this registration is the ONLY thing standing between
// astro-starter and a broken portal. Every `format` value the astro-starter
// generator ever stamps onto a schema field (via `.meta({ format: ... })`)
// MUST have a matching `ajv.addFormat(...)` here — add a new one there
// without its pair here, and `ajv.compile()` throws for EVERY collection in
// that client's content.schema.json, not just the one with the new field,
// which means publishing breaks portal-wide for that client until this file
// is fixed. See the matching note next to `format: 'image'` in
// astro-starter/docs/CMS-BUILDING.md. This now also covers `entries`
// collections (Task 7, entries-service.ts): `writeEntry` validates
// frontmatter through this same `ajv` instance (via `validateCollectionValue`
// called with kind `'singleton'`), so a product's `itemSchema` is just as
// exposed to an unregistered `format` as any JSON collection's is.
ajv.addFormat('image', true);
// `ref:categories` (catalog wave): astro-starter stamps this on any field
// that references a category id — `productSchema.category`,
// `categorySchema.parent` — via `.meta({ format: 'ref:categories' })`. Same
// no-op reasoning as `image`: whether the referenced id actually exists in
// categories.json is not ajv's job (and categories.json isn't even fetched
// here), only the string shape is schema-checked elsewhere (`^[a-z0-9-]{1,64}$`
// on the field itself).
ajv.addFormat('ref:categories', true);
// `date` (blog wave, Task 1): astro-starter stamps this on the blog
// collection's `date`/`updated` fields via `z.iso.date()`. Same CROSS-REPO
// COUPLING trap as `image`/`ref:categories` above — the ajv instance here
// has no `ajv-formats` plugin, so `format: 'date'` is an unrecognized
// keyword and `ajv.compile()` throws for the WHOLE schema (before `pattern`
// or anything else runs) unless it's registered. No-op is correct, not just
// convenient: the actual shape (`YYYY-MM-DD`, 10 chars) is already enforced
// on the same field by the schema's own `pattern` + `maxLength`, which
// `z.iso.date()` also stamps — this registration only has to stop ajv from
// rejecting the format keyword itself, not re-validate the date.
ajv.addFormat('date', true);

/**
 * Память скомпилированных валидаторов: ключ — САМА схема, сериализованная
 * стабильно (см. `stableStringify`), значение — то, что вернул `ajv.compile`.
 *
 * ─── Зачем ──────────────────────────────────────────────────────────────────
 *
 * `ajv.compile` — генератор кода: он собирает и вычисляет функцию-валидатор.
 * Звался он на КАЖДЫЙ `validateCollectionValue`, то есть на каждое сохранение
 * черновика, каждую публикацию и каждую запись товара, — хотя `itemSchema` при
 * этом одна и та же (схема сайта меняется только пересборкой сайта). На
 * массовых операциях с каталогом (пачка товаров, публикация большой коллекции)
 * это чистый CPU в единственном процессе портала, который в этот же момент
 * держит всех остальных клиентов.
 *
 * ─── Почему ключ — схема, а не клиент ───────────────────────────────────────
 *
 * Ключевать по клиенту/коллекции было бы неверно: одна и та же схема приходит
 * от разных клиентов (все сайты на одном стартере) и делила бы валидатор зря, а
 * ПРАВИТЬ ключ при смене схемы пришлось бы вручную. Хэш содержимого не может
 * протухнуть по определению: изменилась схема — изменился ключ. `fetchContentSchema`
 * отдаёт свежий объект (structuredClone) на каждой выдаче, поэтому сравнивать
 * по ссылке нельзя, а по содержимому — можно.
 *
 * ─── Границы ────────────────────────────────────────────────────────────────
 *
 * Map с потолком и вытеснением самого старого — как ETag-память ассетов
 * (routes/content.ts): памяти на каждую когда-либо виденную схему в
 * многоклиентском процессе никто не обещал. Валидаторы ajv не держат состояния
 * между вызовами (кроме `.errors` последнего запуска, который читается
 * синхронно тут же), поэтому переиспользование безопасно.
 *
 * `assertSafePatterns` (ReDoS-guard, M1) НАМЕРЕННО остаётся ПЕРЕД этим кэшем в
 * `validateCollectionValue`: он про безопасность, стоит дёшево (обход дерева
 * без компиляции) и не должен зависеть от того, попали мы в кэш или нет.
 */
const VALIDATOR_CACHE_MAX = 64;
const validatorCache = new Map<string, ReturnType<typeof ajv.compile>>();

/** JSON с ключами объектов в отсортированном порядке — две одинаковые по
 *  смыслу схемы, отличающиеся только порядком ключей, обязаны дать один ключ
 *  кэша (порядок в JSON-схеме не значит ничего). */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** Скомпилированный валидатор для этой схемы — из памяти или свежий. */
function compiledValidator(itemSchema: Record<string, unknown>) {
  const key = stableStringify(itemSchema);
  const cached = validatorCache.get(key);
  if (cached) return cached;

  const validate = ajv.compile(itemSchema);
  // Map хранит порядок вставки — при переполнении выбрасывается самый старый.
  if (validatorCache.size >= VALIDATOR_CACHE_MAX) {
    const oldest = validatorCache.keys().next().value;
    if (oldest !== undefined) validatorCache.delete(oldest);
  }
  validatorCache.set(key, validate);
  return validate;
}

/** Для тестов — как `clearContentSchemaCache`. */
export function clearValidatorCache(): void {
  validatorCache.clear();
}

export interface CollectionContract {
  kind: 'array' | 'singleton';
  filePath: string;
  singletonKey?: string;
  itemSchema: Record<string, unknown>;
  /**
   * Сколько записей вмещает коллекция (`array`). Объявляется генератором
   * стартера РЯДОМ с `itemSchema`, а не внутри него, поэтому ajv его не
   * видит — проверяет `validateCollectionValue`, которому это значение
   * передают оба пути записи. Раньше поля здесь не было вовсе: контракт
   * терял лимит при разборе схемы, и клиент штатно добавлял записи сверх
   * дизайна сайта (CMS-F7, живой прогон 2026-08-30).
   */
  maxItems?: number;
}

/** Where the site wants client uploads committed, and what prefix the
 *  field value gets. Declared by the starter generator in
 *  content.schema.json. */
export interface UploadsContract {
  dir: string;
  valuePrefix: string;
}

/**
 * Contract for an "entries" collection — one Markdown file per item (e.g.
 * catalog products under `src/content/products/<slug>.md`; `.mdx` is
 * deliberately not accepted, see entries-service.ts `ALLOWED_EXTS`), each
 * file holding a frontmatter object validated against `itemSchema` plus an
 * optional Markdown body. See entries-service.ts. Mirrors astro-starter's
 * `EntriesContract` (scripts/generate-content-schema.ts) field-for-field;
 * kept in sync by hand since the two repos don't share a types package.
 */
export interface EntriesContract {
  label: string;
  dir: string;
  ext: string;
  routeBase: string;
  body: { enabled: boolean; format: 'markdown'; label: string };
  itemSchema: Record<string, unknown>;
}

export interface ContentSchemaDocument {
  version: number;
  /** Absent for sites on starter versions before images moved to
   *  src/assets (2026-07) — DEFAULT_UPLOADS applies then. */
  uploads?: UploadsContract;
  collections: Record<string, CollectionContract>;
  /** Entries-коллекции (Task 7) — аддитивное поле: `version` остаётся тем
   *  же, а портал/сайт на прежней версии контракта просто не видит
   *  entries-коллекций вместо падения на незнакомом поле. */
  entries?: Record<string, EntriesContract>;
}

/** Previous (pre src/assets move) behavior: the image is committed to
 *  public/, and the value is a site-absolute path. */
const DEFAULT_UPLOADS: UploadsContract = {
  dir: 'public/images/cms',
  valuePrefix: '/images/cms/',
};

/** Root the `/api/content/asset` preview endpoint (routes/content.ts) reads
 *  bytes from: it always fetches `${SRC_ASSETS_ROOT}/<key>`, where `<key>` is
 *  an image field's value. Exported so `resolveUploadTarget` can check its
 *  invariant against the exact same string the route uses, instead of two
 *  independently-typed `'src/assets'` literals drifting apart. */
export const SRC_ASSETS_ROOT = 'src/assets';

/** Второй корень того же эндпоинта — `?root=public` (CMS-F20). Картинка,
 *  чьё значение начинается со слэша (`/images/placeholder.svg`), лежит в
 *  Astro-проекте именно здесь; раньше портал вёл на неё по адресу САЙТА
 *  клиента, и CSP портала (`img-src 'self' data: blob:`) такую загрузку
 *  запрещал. Теперь байты идут через тот же прокси, что и `src/assets`, —
 *  со своего домена, под той же сессией, тем же PAT и тем же белым списком
 *  расширений. */
export const PUBLIC_ROOT = 'public';

/**
 * Commit directory and value prefix for uploads.
 *
 * WHY NOT A CONSTANT. Sites in the field are on different versions: newer
 * ones keep images under `src/assets/**` and run them through astro:assets
 * (resize, webp, srcset), older ones keep them in `public/`. We ask the
 * site itself rather than hardcoding it — so no client breaks from a portal
 * release, and vice versa.
 *
 * VALIDATION. `dir` comes from a file in the client's repository, so a
 * human can corrupt it too. An empty value (including whitespace-only), an
 * absolute path, or a `..` segment — silently fall back to the default: a
 * commit to "who knows where" is harder to untangle than an unoptimized but
 * working image in public/.
 *
 * INVARIANT: `dir` must equal `${SRC_ASSETS_ROOT}/<valuePrefix without its
 * trailing slash>`. This isn't just style — the `/api/content/asset` preview
 * endpoint hardcodes `SRC_ASSETS_ROOT` as the base it reads commits from, and
 * has no way to learn `dir` itself (it only ever sees a field's *value*, i.e.
 * something built from `valuePrefix`, never the contract). If a site declared
 * a `dir`/`valuePrefix` pair that disagreed with this — say
 * `{ dir: 'src/images/cms', valuePrefix: 'cms/' }` — publishing would still
 * succeed (the image commits to wherever `dir` says) and the live site would
 * still render fine, but every thumbnail request for that field would 404
 * against the endpoint's `src/assets/cms/...` guess, silently, with no error
 * surfaced anywhere near the mismatch. Rejecting the pair here — falling back
 * to DEFAULT_UPLOADS, same as any other malformed `uploads` contract — turns
 * that into "uploads go to public/ instead" (working, just unoptimized)
 * rather than "every image preview in the form is broken."
 */
/**
 * TRAVERSAL. The previous version looked for LITERAL `..` segments only, which
 * the audit flagged as bypassable with `%2e%2e`: `dir` ends up in a GitHub
 * contents-API URL, and a URL parser decodes `%2e%2e` back to `..` and then
 * folds it — so `src/assets/%2e%2e/%2e%2e/.github/workflows` passed the guard
 * and committed outside `src/assets`, i.e. arbitrary files (including CI
 * workflows) into the client's repository.
 *
 * Order matters and is the whole fix: DECODE first, then validate. After
 * decoding, any surviving `%` can only be an over-encoded escape (`%252e`) or a
 * malformed one, and either way it has no business in a repository path, so it
 * is rejected outright. Finally the result must match a positive
 * `^src/assets/…$` pattern — an allowlist of characters anchored at the only
 * root this contract is ever allowed to name — rather than a blocklist of the
 * traversal spellings we happened to think of.
 */
function decodeRepoPath(raw: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw.trim());
  } catch {
    // Malformed escape (`%zz`, a lone `%`) — not a path we will commit to.
    return null;
  }
  if (decoded.includes('%')) return null;
  return decoded;
}

/** `src/assets` itself, or `src/assets/<something>` — nothing else: no `..`,
 *  no absolute path, no backslashes, no NUL, no percent escapes (already
 *  rejected above). The bare-root form (CMS-F2) is what both starters emit:
 *  `{ dir: 'src/assets', valuePrefix: '' }` — the registry key IS the field
 *  value, counted from src/assets. */
const UPLOAD_DIR_RE = /^src\/assets(?:\/[A-Za-z0-9._/-]+)?$/;

export function resolveUploadTarget(doc: { uploads?: UploadsContract }): UploadsContract {
  const u = doc.uploads;
  if (!u || typeof u.dir !== 'string' || typeof u.valuePrefix !== 'string') return DEFAULT_UPLOADS;

  const decodedDir = decodeRepoPath(u.dir);
  if (!decodedDir) return DEFAULT_UPLOADS;
  const dir = decodedDir.replace(/\/+$/, '');
  if (!UPLOAD_DIR_RE.test(dir)) return DEFAULT_UPLOADS;
  // Even inside the allowed character set, `..` as a whole segment must go: the
  // regex permits dots so that `src/assets/cms.v2` works.
  if (dir.split('/').some((segment) => segment === '..' || segment === '')) return DEFAULT_UPLOADS;

  // An EMPTY valuePrefix is legitimate — it pairs with `dir: 'src/assets'`
  // exactly (CMS-F2: portal drift from the starter convention silently sent
  // every image to public/images/cms). The invariant below still holds for it:
  // the preview endpoint reads `src/assets/<value>`, and with an empty prefix
  // the value is the bare filename, i.e. exactly `${dir}/<name>`.
  const decodedPrefix = decodeRepoPath(u.valuePrefix);
  if (decodedPrefix === null) return DEFAULT_UPLOADS;
  const trimmedPrefix = decodedPrefix.replace(/\/+$/, '');
  const expectedDir = trimmedPrefix ? `${SRC_ASSETS_ROOT}/${trimmedPrefix}` : SRC_ASSETS_ROOT;
  if (dir !== expectedDir) return DEFAULT_UPLOADS;
  return { dir, valuePrefix: decodedPrefix };
}

/**
 * CMS-F5: до кэша content.schema.json (~35 КБ) тянулся из GitHub на КАЖДЫЙ
 * API-запрос — ~20 раз на один вход в редактор, главная причина «очень долго
 * грузится». TTL 60 с — окно, в котором пересборка сайта с новой схемой ещё
 * не видна форме; портал сам этот файл никогда не пишет, поэтому с
 * собственными публикациями кэш разъехаться не может.
 */
const SCHEMA_CACHE_TTL_MS = 60_000;

/**
 * Хранится Promise, а не значение — single-flight: N параллельных промахов
 * (батч-загрузка редактора) делят ОДИН GitHub-запрос вместо N одновременных.
 * Ключ включает repo/branch/contentRoot: репровижн клиента на другой
 * репозиторий/подкаталог не должен доживать на чужой схеме до конца TTL.
 */
const schemaCache = new Map<string, { at: number; promise: Promise<ContentSchemaDocument> }>();

function schemaCacheKey(client: PortalClient): string {
  return `${client.id}:${client.repoOwner}/${client.repoName}@${client.branch}:${client.contentRoot ?? ''}`;
}

/** Для тестов — same escape hatch as `clearEntriesListingCache`. */
export function clearContentSchemaCache(): void {
  schemaCache.clear();
}

export async function fetchContentSchema(
  client: PortalClient,
  encryptionKey: string,
  now: number = Date.now(),
): Promise<ContentSchemaDocument> {
  const key = schemaCacheKey(client);
  const hit = schemaCache.get(key);
  // structuredClone на КАЖДОЙ выдаче: один и тот же объект схемы уходит и в
  // ajv.compile, и в JSON-ответ, и в мутирующие руки вызывающих — тот же
  // класс бага, из-за которого выключен кэш gray-matter (entries-service.ts).
  if (hit && now - hit.at < SCHEMA_CACHE_TTL_MS) return structuredClone(await hit.promise);

  const promise = (async () => {
    const pat = decrypt(client.githubPatEncrypted, encryptionKey);
    const { content } = await getFileContents(
      client.repoOwner,
      client.repoName,
      withContentRoot(client.contentRoot, 'content.schema.json'),
      client.branch,
      pat,
    );
    return JSON.parse(content) as ContentSchemaDocument;
  })();
  schemaCache.set(key, { at: now, promise });

  try {
    return structuredClone(await promise);
  } catch (err) {
    // Ошибка (404, rate-limit, битый JSON) НЕ кэшируется — иначе один сбой
    // GitHub превращался бы в минуту гарантированно пустого редактора.
    if (schemaCache.get(key)?.promise === promise) schemaCache.delete(key);
    throw err;
  }
}

/**
 * Ускорение портала, пакет 1 (2026-08-19): ЗНАЧЕНИЯ коллекций.
 *
 * Схема кэшировалась с CMS-F5, а сами JSON-файлы — нет: каждый заход в
 * редактор перечитывал из GitHub все ~19 файлов сайта, и это осталось
 * главной ценой холодного старта. Портал не хранит контент (источник правды
 * — репозиторий), поэтому кэш здесь — единственный способ не платить
 * round-trip повторно.
 *
 * ГРАНИЦЫ. TTL 60 с — окно, в котором правка, сделанная НАПРЯМУЮ в GitHub,
 * ещё не видна редактору. Собственные публикации портала окно не открывают:
 * `publishCollection` сбрасывает ключ сразу после успешного коммита. И
 * главное — sha для публикации по-прежнему читается ЖИВЬЁМ (карта
 * portal.md, инвариант 10): именно он ловит чужую правку и превращает её в
 * честный конфликт, а не в тихую перезапись.
 *
 * Кэшируется СТРОКА (тело файла), а не разобранный объект — строки
 * неизменяемы, поэтому клонировать на выдаче, как схему, не нужно.
 */
const COLLECTION_VALUE_TTL_MS = 60_000;

/** Promise, а не значение — single-flight: батч-загрузка редактора не
 *  превращает N параллельных промахов в N одновременных запросов. */
const collectionValueCache = new Map<string, { at: number; promise: Promise<string> }>();

function collectionValueKey(client: PortalClient, filePath: string): string {
  return `${client.id}:${client.repoOwner}/${client.repoName}@${client.branch}:${client.contentRoot ?? ''}:${filePath}`;
}

/** Для тестов — как `clearContentSchemaCache`. */
export function clearCollectionValueCache(): void {
  collectionValueCache.clear();
}

/** Сброс одной коллекции. Зовётся из `publishCollection` сразу после
 *  успешного коммита: следующий читатель обязан увидеть опубликованное. */
export function invalidateCollectionValue(client: PortalClient, filePath: string): void {
  collectionValueCache.delete(collectionValueKey(client, filePath));
}

/**
 * Тело файла коллекции (site-root-относительный `filePath` из контракта).
 * Единственная точка чтения значений для роутов `/api/content` — `pat`
 * приходит уже расшифрованным (роут делает это один раз на запрос).
 */
export async function readCollectionValue(
  client: PortalClient,
  pat: string,
  filePath: string,
  now: number = Date.now(),
): Promise<string> {
  const key = collectionValueKey(client, filePath);
  const hit = collectionValueCache.get(key);
  if (hit && now - hit.at < COLLECTION_VALUE_TTL_MS) return hit.promise;

  const promise = getFileContents(
    client.repoOwner,
    client.repoName,
    withContentRoot(client.contentRoot, filePath),
    client.branch,
    pat,
  ).then((res) => res.content);
  collectionValueCache.set(key, { at: now, promise });

  try {
    return await promise;
  } catch (err) {
    // Сбой (404, rate-limit, сеть) не кэшируется — иначе одна неудача
    // держала бы коллекцию пустой целую минуту.
    if (collectionValueCache.get(key)?.promise === promise) collectionValueCache.delete(key);
    throw err;
  }
}

export interface FieldError {
  path: string;
  message: string;
}

export type ValidationResult = { ok: true } | { ok: false; errors: FieldError[] };

/** Русское склонение по числу: 1 элемент, 2 элемента, 5 элементов. */
function plural(n: number, one: string, few: string, many: string): string {
  const mod100 = Math.abs(n) % 100;
  const mod10 = mod100 % 10;
  if (mod100 >= 11 && mod100 <= 14) return many;
  if (mod10 === 1) return one;
  if (mod10 >= 2 && mod10 <= 4) return few;
  return many;
}

/** Ajv's default English messages, translated to the Russian phrasing the
 * client-portal UI shows next to a field.
 *
 * Покрывать нужно КАЖДОЕ ключевое слово, которое встречается в схемах сайтов:
 * ветка `default` возвращает `e.message`, а это сырой английский ajv, и он
 * уезжает клиенту в интерфейс. Живой прогон 2026-08-30 (CMS-F9) поймал ровно
 * это: `must NOT have more than 3 items` рядом с переведённым «не больше 5» —
 * переводили по мере встречи, а не по списку. Добавляешь в схемы новое
 * ключевое слово — добавь сюда и строку в `it.each` теста. */
function translateAjvError(e: ErrorObject): string {
  const limitOf = (): number => (e.params as { limit: number }).limit;
  switch (e.keyword) {
    case 'maximum':
      return `не больше ${limitOf()}`;
    case 'minimum':
      return `не меньше ${limitOf()}`;
    case 'exclusiveMaximum':
      return `меньше ${limitOf()}`;
    case 'exclusiveMinimum':
      return `больше ${limitOf()}`;
    case 'multipleOf':
      return `должно быть кратно ${(e.params as { multipleOf: number }).multipleOf}`;
    case 'required':
      return 'обязательное поле';
    case 'minLength':
      return limitOf() === 1
        ? 'обязательное поле'
        : `минимум ${limitOf()} ${plural(limitOf(), 'символ', 'символа', 'символов')}`;
    case 'maxLength':
      return `не больше ${limitOf()} ${plural(limitOf(), 'символа', 'символов', 'символов')}`;
    case 'minItems':
      return `минимум ${limitOf()} ${plural(limitOf(), 'элемент', 'элемента', 'элементов')}`;
    case 'maxItems':
      return `не больше ${limitOf()} ${plural(limitOf(), 'элемента', 'элементов', 'элементов')}`;
    case 'uniqueItems':
      return 'значения не должны повторяться';
    case 'pattern':
    case 'format':
      return 'недопустимый формат';
    case 'enum':
      return 'недопустимое значение';
    case 'type':
      return 'неверный тип';
    case 'additionalProperties':
      return 'лишнее поле';
    default:
      return 'ошибка валидации';
  }
}

/** Ajv points `required`/`additionalProperties` errors at the *container*
 * (e.g. `''` for a missing top-level key), with the actual property name
 * tucked away in `params`. Fold it back into the path so callers get a
 * pointer straight at the offending field, e.g. `/rating` not `/`. */
function ajvErrorPath(e: ErrorObject): string {
  if (e.keyword === 'required') {
    return `${e.instancePath}/${(e.params as { missingProperty: string }).missingProperty}`;
  }
  if (e.keyword === 'additionalProperties') {
    return `${e.instancePath}/${(e.params as { additionalProperty: string }).additionalProperty}`;
  }
  return e.instancePath;
}

/**
 * Rejects the two characters `</` anywhere in a content string.
 *
 * WHY, and why HERE. Audit H-4: FAQ text reaches `JsonLd.astro`'s `set:html`
 * through `JSON.stringify`, which does not escape `<` or `/` — so
 * `</script><script>…` leaves the JSON-LD block byte-for-byte and executes on
 * the client's PUBLIC production site, with nothing more than content-editor
 * rights. The proper fix is escaping in the template, and another agent is
 * making it in astro-starter.
 *
 * This check is deliberately kept anyway, for two reasons. Defence in depth —
 * `set:html` is not the only place content is interpolated, and the next such
 * place will not come with its own review. And, more concretely: every site
 * already deployed from an older starter revision will NEVER receive the
 * template fix (it lands in new builds only), so for those sites the portal is
 * the only layer that can refuse the payload at all.
 *
 * `</` rather than `<`: a lone `<` is legitimate content («цена < 1000 ₽»),
 * while `</` has no meaning in prose and is required to close the script
 * element the payload has to escape from.
 */
const CLOSING_TAG = '</';
const CLOSING_TAG_MESSAGE = 'Недопустимая последовательность «</» — уберите разметку из текста';

function collectMarkupErrors(value: unknown, path: string, out: FieldError[]): void {
  if (typeof value === 'string') {
    if (value.includes(CLOSING_TAG)) out.push({ path, message: CLOSING_TAG_MESSAGE });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => collectMarkupErrors(v, `${path}/${i}`, out));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      collectMarkupErrors(v, `${path}/${k}`, out);
    }
  }
}

function requiredFieldNames(schema: Record<string, unknown>): string[] {
  const required = schema['required'];
  return Array.isArray(required) ? required.filter((r): r is string => typeof r === 'string') : [];
}

/**
 * M1 (deep-hunt) — ReDoS: `content.schema.json` is attacker-influenced input
 * (a compromised GitHub account, a hand-edited file, a bug in whatever
 * generated it — see `InvalidContractError`'s doc comment for the general
 * trust-level argument), and a JSON Schema `pattern` becomes a live `RegExp`
 * the moment `ajv.compile` builds a validator from it. A catastrophically
 * backtracking pattern (e.g. `^(a+)+$`) run against attacker-chosen STRING
 * DATA at validate time can hang this process's single event loop for every
 * tenant, not just the one whose schema carries it. Walks every `pattern`
 * keyword reachable from `itemSchema` — object `properties` at any depth,
 * array `items`, and each branch of `anyOf`/`oneOf`/`allOf` (the JSON Schema
 * shapes `z.toJSONSchema()` can actually produce) — same traversal shape the
 * astro-starter side's own H-4 "every string field is capped" test walks.
 *
 * I1 (re-review): `ajv.compile` is the single compile path, and it compiles a
 * regex for EVERY applicator keyword — not just the three above. The threat
 * model is a hand-edited / compromised `content.schema.json`, so the walk must
 * cover every keyword ajv can reach a `pattern` (or a `patternProperties` KEY,
 * itself a compiled regex) through: object maps (`properties`,
 * `patternProperties`, `dependentSchemas`, `$defs`/`definitions`), single
 * sub-schemas (`items` as one schema, `additionalItems`, `additionalProperties`,
 * `propertyNames`, `contains`, `not`, `if`/`then`/`else`), sub-schema arrays
 * (`anyOf`/`oneOf`/`allOf`, `prefixItems`, `items` as a tuple), and `$ref`
 * pointers into local `$defs`/`definitions` (resolved and walked, with a
 * visited-set so a `$ref` cycle can't recurse forever). Otherwise a pattern
 * hidden under e.g. `additionalProperties`, a `patternProperties` key, or
 * `prefixItems[0]` sails past the guard and ajv still compiles it.
 */
function decodeRefToken(token: string): string {
  // JSON Pointer unescape: `~1` → `/`, `~0` → `~` (in that order, per RFC 6901).
  return token.replace(/~1/g, '/').replace(/~0/g, '~');
}

function resolveLocalRef(root: unknown, ref: string): unknown {
  // Only same-document pointers (`#/$defs/Foo`, `#/definitions/Bar/...`) — an
  // external `$ref` isn't something we resolve here (ajv would reject it too).
  const parts = ref.slice(2).split('/').map(decodeRefToken);
  let cur: unknown = root;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function walkSchemaPatterns(schema: unknown, onPattern: (pattern: string) => void): void {
  const root = schema;
  const visitedRefs = new Set<string>();

  function walk(node: unknown): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const el of node) walk(el);
      return;
    }
    const s = node as Record<string, unknown>;

    // The direct ReDoS surface: a live `pattern` string.
    if (typeof s['pattern'] === 'string') onPattern(s['pattern']);

    // `patternProperties`: each KEY is a property-name regex ajv compiles
    // (check it too), and each value is a sub-schema (may carry its own
    // `pattern`).
    if (s['patternProperties'] && typeof s['patternProperties'] === 'object') {
      for (const [key, sub] of Object.entries(s['patternProperties'] as Record<string, unknown>)) {
        onPattern(key);
        walk(sub);
      }
    }

    // Applicators whose value is a MAP of sub-schemas.
    for (const key of ['properties', 'dependentSchemas', '$defs', 'definitions']) {
      const map = s[key];
      if (map && typeof map === 'object' && !Array.isArray(map))
        for (const sub of Object.values(map as Record<string, unknown>)) walk(sub);
    }

    // Applicators whose value is a SINGLE sub-schema (a boolean like
    // `additionalProperties: false` is `typeof 'boolean'` → skipped). `items`
    // as one schema lands here; `items` as a tuple array is handled by the
    // generic array dispatch at the top of `walk`.
    for (const key of [
      'items',
      'additionalItems',
      'additionalProperties',
      'propertyNames',
      'contains',
      'not',
      'if',
      'then',
      'else',
    ]) {
      if (s[key] && typeof s[key] === 'object') walk(s[key]);
    }

    // Applicators whose value is an ARRAY of sub-schemas.
    for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems']) {
      const branches = s[key];
      if (Array.isArray(branches)) for (const branch of branches) walk(branch);
    }

    // `$ref` into local `$defs`/`definitions` — ajv resolves and compiles the
    // target, so a catastrophic pattern behind a ref is just as live. Follow
    // same-document pointers only; the visited-set breaks `$ref` cycles.
    if (typeof s['$ref'] === 'string') {
      const ref = s['$ref'];
      if (ref.startsWith('#/') && !visitedRefs.has(ref)) {
        visitedRefs.add(ref);
        walk(resolveLocalRef(root, ref));
      }
    }
  }

  walk(schema);
}

/** Throws `InvalidContractError` at the first unsafe (or unparseable —
 *  `safeRegex` itself treats a regex it can't even construct as unsafe)
 *  `pattern` found, BEFORE `ajv.compile` ever turns it into a live `RegExp`
 *  that could later run against attacker-chosen data. See
 *  `walkSchemaPatterns`'s doc comment for why this check exists here. */
function assertSafePatterns(itemSchema: Record<string, unknown>): void {
  let unsafe = false;
  walkSchemaPatterns(itemSchema, (pattern) => {
    if (unsafe) return;
    if (!safeRegex(pattern)) unsafe = true;
  });
  if (unsafe) throw new InvalidContractError('Небезопасный шаблон в контракте');
}

/**
 * Значение по ajv-указателю `instancePath` внутри одного элемента.
 * Указатель — JSON Pointer, поэтому разэкранируем `~1` (/) и `~0` (~).
 */
function valueAtInstancePath(item: unknown, instancePath: string): unknown {
  if (!instancePath) return item;
  let cur: unknown = item;
  for (const raw of instancePath.split('/').slice(1)) {
    if (cur === null || typeof cur !== 'object') return undefined;
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** «Поле просто не заполнено» — пустая строка или одни пробелы. */
function isBlankValue(value: unknown): boolean {
  return typeof value === 'string' && value.trim() === '';
}

export function validateCollectionValue(
  itemSchema: Record<string, unknown>,
  kind: 'array' | 'singleton',
  value: unknown,
  // QA-9 (deep-hunt cheap fix): a DRAFT (frontmatter.draft === true, entries
  // only — see entries-service.ts's `writeEntry`) may be saved incomplete —
  // filled in later, and never built while still a draft — so "missing
  // required field" must not block the save. type/format/maxLength/pattern/
  // `</`-reject/slug-shape all keep firing regardless: those are about the
  // VALUE being malformed or dangerous, not merely absent, and a draft is
  // still real content that could otherwise slip something unsafe past
  // validation just by also being incomplete. Existing callers all default
  // to `false` (unchanged behaviour) — `publishCollection` never passes
  // `true` (a publish is always full validation, draft or not).
  skipRequired = false,
  // CMS-F7: лимит длины КОЛЛЕКЦИИ — он объявлен в content.schema.json рядом с
  // `itemSchema`, а не внутри него, поэтому ajv его в принципе не видит.
  // Проверяем здесь, а не в роуте, чтобы лимит действовал на каждом пути
  // записи (черновик, публикация) — забыть его вызовом отдельной функции
  // ровно так же легко, как забыть было раньше. На `skipRequired` (черновик)
  // НЕ смотрим сознательно: черновику прощается незаполненность, а не размер —
  // лишние записи попадут в репозиторий и сломают вёрстку одинаково.
  maxItems?: number,
): ValidationResult {
  if (kind === 'array' && !Array.isArray(value)) {
    return { ok: false, errors: [{ path: '', message: 'значение должно быть массивом' }] };
  }

  if (kind === 'array' && typeof maxItems === 'number' && (value as unknown[]).length > maxItems) {
    return {
      ok: false,
      errors: [
        {
          path: '',
          message: `не больше ${maxItems} ${plural(maxItems, 'записи', 'записей', 'записей')}`,
        },
      ],
    };
  }

  // M1: before compile — see `assertSafePatterns`'s doc comment. Стоит ПЕРЕД
  // кэшем валидаторов сознательно: проверка про безопасность и не должна
  // зависеть от того, попали мы в кэш (см. `compiledValidator`).
  assertSafePatterns(itemSchema);

  const validateItem = compiledValidator(itemSchema);
  const items: unknown[] = kind === 'array' ? (value as unknown[]) : [value];
  const requiredFields = requiredFieldNames(itemSchema);

  const errors: FieldError[] = [];
  items.forEach((item, i) => {
    // instancePath from ajv never carries the array index (validation runs
    // per-item) — prefix it ourselves so callers can point at `/0/rating`.
    const prefix = kind === 'array' ? `/${i}` : '';
    const itemErrors: FieldError[] = [];

    if (!validateItem(item)) {
      for (const e of validateItem.errors ?? []) {
        // QA-9: ajv's `required` keyword is exactly "this key is absent" —
        // every OTHER keyword (type/maxLength/pattern/…) still fires even
        // for a field that happens to also be required, so a present-but-
        // malformed value is never silently let through just because
        // `skipRequired` is set.
        if (skipRequired && e.keyword === 'required') continue;
        // CMS-F21: фильтра по одному ключевому слову `required` МАЛО.
        // Схемы выражают обязательность и через `minLength: 1` (так написана
        // схема каталога), а форма шлёт незаполненные поля не отсутствующими,
        // а пустыми строками — значит ajv видит не `required`, а `minLength`,
        // ошибка проходит фильтр насквозь, и черновик товара с одними
        // названием и категорией не сохранялся вовсе (400 «обязательное
        // поле»). Поэтому под `skipRequired` прощаем ЛЮБУЮ ошибку, если
        // значение поля — пустая строка: это ровно «ещё не заполнено».
        // Заполненное, но неверное (тип, длина, шаблон, `</`) по-прежнему
        // ловится — значение тогда не пустое, и ветка не срабатывает.
        if (skipRequired && isBlankValue(valueAtInstancePath(item, e.instancePath))) continue;
        itemErrors.push({ path: `${prefix}${ajvErrorPath(e)}`, message: translateAjvError(e) });
      }
    }

    // ajv's `required` only catches an ABSENT key; a present-but-blank
    // string (or all whitespace) must fail too, since "required" means
    // "actually filled in" from the client's point of view. Skipped
    // wholesale under `skipRequired` — same reasoning as the `required`
    // keyword filter above, just for the half of "required" ajv itself
    // doesn't enforce.
    if (!skipRequired && item !== null && typeof item === 'object' && !Array.isArray(item)) {
      for (const name of requiredFields) {
        const fieldValue = (item as Record<string, unknown>)[name];
        if (typeof fieldValue === 'string' && fieldValue.trim() === '') {
          const path = `${prefix}/${name}`;
          if (!itemErrors.some((e) => e.path === path)) {
            itemErrors.push({ path, message: 'обязательное поле' });
          }
        }
      }
    }

    // Markup reject runs regardless of whether the item passed its schema:
    // a valid-looking string is exactly the case that matters here.
    collectMarkupErrors(item, prefix, itemErrors);

    errors.push(...itemErrors);
  });

  return errors.length ? { ok: false, errors } : { ok: true };
}

/** "Исправьте N полей", with the Russian noun agreeing with N the way the
 * portal UI expects (1 → поле, 2–4 → поля, else → полей). */
export function formatValidationSummary(errorCount: number): string {
  const noun = errorCount === 1 ? 'поле' : errorCount >= 2 && errorCount <= 4 ? 'поля' : 'полей';
  return `Исправьте ${errorCount} ${noun}`;
}

/** Thrown by `publishCollection` when the draft fails validation, so the
 * route layer can report the same `{ code: 'VALIDATION', fields }` shape it
 * uses for the PUT (save) path, instead of a flattened error string. */
export class ContentValidationError extends Error {
  readonly fields: FieldError[];

  constructor(fields: FieldError[]) {
    super(formatValidationSummary(fields.length));
    this.name = 'ContentValidationError';
    this.fields = fields;
  }
}

/**
 * Thrown when `content.schema.json` — a file inside the CLIENT's own
 * repository, so attacker-influenced input, same trust level as any other
 * repository content — names a contract this codebase refuses to act on.
 * Originally entries-service.ts's own class (a corrupt `entries` stanza);
 * lives HERE now (M1, deep-hunt) because `validateCollectionValue` below
 * throws it too, for a schema whose `pattern` is a ReDoS vector — and
 * `entries-service.ts` re-exports this exact class (not a lookalike with the
 * same name) so its own `assertValidContract`/route-level `instanceof`
 * checks keep matching regardless of which module actually threw.
 */
export class InvalidContractError extends Error {
  constructor(message = 'Некорректный контракт entries-коллекции') {
    super(message);
    this.name = 'InvalidContractError';
  }
}

export function saveDraft(
  db: DbClient,
  clientId: string,
  collection: string,
  value: unknown,
): void {
  const valueJson = JSON.stringify(value);
  const existing = db
    .select()
    .from(portalDrafts)
    .where(and(eq(portalDrafts.clientId, clientId), eq(portalDrafts.collection, collection)))
    .get();

  if (existing) {
    db.update(portalDrafts)
      .set({ valueJson, updatedAt: sql`(datetime('now'))` })
      .where(and(eq(portalDrafts.clientId, clientId), eq(portalDrafts.collection, collection)))
      .run();
  } else {
    db.insert(portalDrafts).values({ clientId, collection, valueJson }).run();
  }
}

export function getDraft(db: DbClient, clientId: string, collection: string): unknown | null {
  const row = db
    .select()
    .from(portalDrafts)
    .where(and(eq(portalDrafts.clientId, clientId), eq(portalDrafts.collection, collection)))
    .get();
  return row ? JSON.parse(row.valueJson) : null;
}

export function clearDraft(db: DbClient, clientId: string, collection: string): void {
  db.delete(portalDrafts)
    .where(and(eq(portalDrafts.clientId, clientId), eq(portalDrafts.collection, collection)))
    .run();
}

/** Thrown by `publishCollection` when a draft references an upload that no
 * longer exists on disk (portal restart between save and publish, or the
 * boot-time GC sweep reaped an abandoned upload). No commit — image or
 * JSON — has happened when this is thrown; the route layer maps it to a
 * dedicated `IMAGE_MISSING` error code. */
export class ImageMissingError extends Error {
  constructor() {
    super('Изображение не найдено — загрузите заново');
    this.name = 'ImageMissingError';
  }
}

const FD_UPLOAD_PREFIX = 'fd-upload://';

/** Recursively collects the bare `<uuid>.<ext>` name out of every
 * `fd-upload://<name>` leaf string in `value` (objects and arrays at any
 * depth), appending each *unique* name to `out` in first-occurrence order.
 * A file referenced from two fields is committed/deleted exactly once.
 * Exported — entries-service.ts's `writeEntry` reuses this exact walk over a
 * frontmatter object, same as `publishCollection` does over a draft value. */
export function collectUploadNames(value: unknown, out: string[], seen: Set<string>): void {
  if (typeof value === 'string' && value.startsWith(FD_UPLOAD_PREFIX)) {
    const name = value.slice(FD_UPLOAD_PREFIX.length);
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectUploadNames(v, out, seen);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>))
      collectUploadNames(v, out, seen);
  }
}

/** Structurally clones `value`, replacing every `fd-upload://<name>` leaf
 * string whose name is in `pathFor` with the committed repo path. Anything
 * not covered by `pathFor` (there shouldn't be any, `collectUploadNames`
 * feeds it) passes through unchanged. Exported for entries-service.ts —
 * same rewrite, applied to a frontmatter object instead of a draft value. */
export function rewriteUploadPaths(value: unknown, pathFor: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string' && value.startsWith(FD_UPLOAD_PREFIX)) {
    const name = value.slice(FD_UPLOAD_PREFIX.length);
    return pathFor.get(name) ?? value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => rewriteUploadPaths(v, pathFor));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = rewriteUploadPaths(v, pathFor);
    }
    return out;
  }
  return value;
}

/** Commits one uploaded image to `<dir>/<name>`. PUT without a
 * sha first — a freshly-generated upload uuid essentially never already
 * exists at that path, so the common case is one request. Only on a
 * `GithubConflictError` (422: path exists) do we pay for a second round
 * trip to fetch the current sha and retry as an update, so re-publishing
 * the same draft (e.g. after a prior publish attempt's JSON commit failed)
 * doesn't hard-fail on the image step. Exported — entries-service.ts's
 * `writeEntry` reuses this verbatim for a frontmatter's images. */
export async function commitImage(
  client: PortalClient,
  pat: string,
  dir: string,
  name: string,
  bytes: Buffer,
): Promise<void> {
  // `dir` из контракта — site-root-относительный; contentRoot (монорепо,
  // CMS-F1) добавляется здесь, на границе GitHub-вызова.
  const path = withContentRoot(client.contentRoot, `${dir}/${name}`);
  const message = 'content: add image via CMS portal';
  try {
    await putBinaryFileContents(
      client.repoOwner,
      client.repoName,
      path,
      client.branch,
      pat,
      bytes,
      undefined,
      message,
    );
  } catch (err) {
    if (!(err instanceof GithubConflictError)) throw err;
    const { sha } = await getFileContents(
      client.repoOwner,
      client.repoName,
      path,
      client.branch,
      pat,
    );
    await putBinaryFileContents(
      client.repoOwner,
      client.repoName,
      path,
      client.branch,
      pat,
      bytes,
      sha,
      message,
    );
  }
}

/**
 * M2 (deep-hunt): astro-starter's own build enforces three invariants over
 * the `categories` collection — no duplicate `id`, every `parent` resolves
 * to a real category, and the tree never nests past two levels (including
 * self-reference, `parent === id`, which IS a depth-1 cycle) — via
 * `assertCategoryDepth` in `scripts/generate-content-schema.ts`. The portal
 * never ran any of that before publishing, so a client who broke one of
 * those rules found out only after the site failed to build: an unreadable
 * astro stack trace on a screen they never see, with no path back to "which
 * category, why". Ported here (same checks, RU messages bound to the
 * offending record's own field) so the SAME class of mistake surfaces as an
 * ordinary `{ code: 'VALIDATION', fields }` response — identical shape and
 * route handling to a bad `maxLength`, no special-casing needed downstream.
 *
 * Deliberately generic over `value` (not `CategoryLike[]`) — `publishCollection`
 * calls this on a draft that's already passed `validateCollectionValue`'s own
 * ajv/required checks in the common case, but a `categories`-named collection
 * with a schema that doesn't actually look like categories (a misconfigured
 * client, or a hand-edited content.schema.json) must not crash this function;
 * it just finds nothing to complain about and returns `[]`.
 */
function categoryTreeErrors(value: unknown): FieldError[] {
  if (!Array.isArray(value)) return [];
  const errors: FieldError[] = [];

  // Duplicate ids first, and bail out before the parent/depth pass below —
  // with a duplicate id present, `byId` (keyed by id) can only ever resolve
  // to ONE of the colliding records, so any parent/depth verdict involving
  // that id would be arbitrary rather than wrong-but-honest. Matches
  // astro-starter's own `assertCategoryDepth` ordering (duplicates checked,
  // and thrown on, before the parent walk).
  const positionsById = new Map<string, number[]>();
  value.forEach((c, i) => {
    const id =
      c !== null && typeof c === 'object' ? (c as Record<string, unknown>)['id'] : undefined;
    if (typeof id !== 'string') return;
    const positions = positionsById.get(id) ?? [];
    positions.push(i);
    positionsById.set(id, positions);
  });
  const duplicates = [...positionsById.entries()].filter(([, positions]) => positions.length > 1);
  if (duplicates.length > 0) {
    for (const [id, positions] of duplicates) {
      for (const i of positions) {
        errors.push({
          path: `/${i}/id`,
          message: `Дублирующийся id «${id}» (встречается ${positions.length} раз) — id категории должен быть уникальным.`,
        });
      }
    }
    return errors;
  }

  const byId = new Map(
    value
      .map((c, i) => [c, i] as const)
      .filter(
        (pair): pair is [Record<string, unknown>, number] =>
          pair[0] !== null && typeof pair[0] === 'object' && typeof pair[0]['id'] === 'string',
      )
      .map(([c, i]) => [c['id'] as string, { cat: c, index: i }] as const),
  );

  value.forEach((c, i) => {
    if (c === null || typeof c !== 'object') return;
    const rec = c as Record<string, unknown>;
    const id = typeof rec['id'] === 'string' ? rec['id'] : undefined;
    const parent = typeof rec['parent'] === 'string' && rec['parent'] ? rec['parent'] : undefined;
    if (!parent) return;

    if (id !== undefined && parent === id) {
      errors.push({
        path: `/${i}/parent`,
        message: `Категория «${id}» не может быть родителем самой себе.`,
      });
      return;
    }

    const parentEntry = byId.get(parent);
    if (!parentEntry) {
      errors.push({
        path: `/${i}/parent`,
        message: `Родительская категория «${parent}» не найдена среди категорий каталога.`,
      });
      return;
    }

    const grandparent =
      typeof parentEntry.cat['parent'] === 'string' && parentEntry.cat['parent']
        ? (parentEntry.cat['parent'] as string)
        : undefined;
    if (grandparent) {
      errors.push({
        path: `/${i}/parent`,
        message: `Превышена допустимая глубина дерева категорий — «${parent}» сама является дочерней категорией (допускается не более 2 уровней).`,
      });
    }
  });

  return errors;
}

export async function publishCollection(
  db: DbClient,
  client: PortalClient,
  collectionName: string,
  encryptionKey: string,
): Promise<{ value: unknown }> {
  const schemaDoc = await fetchContentSchema(client, encryptionKey);
  const uploads = resolveUploadTarget(schemaDoc);
  if (!Object.hasOwn(schemaDoc.collections, collectionName)) {
    throw new Error(`Неизвестная коллекция: ${collectionName}`);
  }
  const collection = schemaDoc.collections[collectionName]!;

  const draftValue = getDraft(db, client.id, collectionName);
  if (draftValue === null) throw new Error('Нет несохранённых изменений для публикации');

  const validation = validateCollectionValue(
    collection.itemSchema,
    collection.kind,
    draftValue,
    false,
    collection.maxItems,
  );
  // M2 (deep-hunt): the category-tree invariants astro-starter's own build
  // enforces — see `categoryTreeErrors`'s doc comment. Merged into ONE
  // `ContentValidationError` alongside any schema-validation errors so the
  // client sees every problem in a single round trip, in the same familiar
  // `{ code: 'VALIDATION', fields }` shape.
  const treeErrors = collectionName === 'categories' ? categoryTreeErrors(draftValue) : [];
  const allErrors = [...(validation.ok ? [] : validation.errors), ...treeErrors];
  if (allErrors.length > 0) {
    throw new ContentValidationError(allErrors);
  }

  const pat = decrypt(client.githubPatEncrypted, encryptionKey);

  // Every fd-upload:// reference, unique + first-occurrence order. Read all
  // of them from disk BEFORE committing anything: a single missing file
  // must abort the whole publish with zero GitHub writes (image or JSON),
  // not a half-applied one. `client.id` — never a value parsed out of the
  // draft — is the only clientId readUpload ever sees, so a crafted
  // fd-upload:// value can only ever address this client's own uploads.
  const uploadNames: string[] = [];
  collectUploadNames(draftValue, uploadNames, new Set());

  const uploadBytes = new Map<string, Buffer>();
  for (const name of uploadNames) {
    const bytes = readUpload(client.id, name);
    if (bytes === null) throw new ImageMissingError();
    uploadBytes.set(name, bytes);
  }

  for (const name of uploadNames) {
    await commitImage(client, pat, uploads.dir, name, uploadBytes.get(name)!);
  }

  const pathFor = new Map(uploadNames.map((name) => [name, `${uploads.valuePrefix}${name}`]));
  const publishedValue =
    uploadNames.length === 0 ? draftValue : rewriteUploadPaths(draftValue, pathFor);

  const collectionRepoPath = withContentRoot(client.contentRoot, collection.filePath);
  const { sha: currentSha } = await getFileContents(
    client.repoOwner,
    client.repoName,
    collectionRepoPath,
    client.branch,
    pat,
  );

  const fileValue =
    collection.kind === 'singleton' && collection.singletonKey
      ? { [collection.singletonKey]: publishedValue }
      : publishedValue;

  await putFileContents(
    client.repoOwner,
    client.repoName,
    collectionRepoPath,
    client.branch,
    pat,
    JSON.stringify(fileValue, null, 2) + '\n',
    currentSha,
    `content: update ${collectionName} via CMS portal`,
  );

  // Пакет 1: опубликованное обязано быть видно СРАЗУ — сбрасываем кэш
  // значения этой коллекции (TTL здесь не ждём).
  invalidateCollectionValue(client, collection.filePath);

  // Best-effort cleanup — the publish already succeeded (JSON committed,
  // draft about to be cleared); a stray leftover upload file is a minor
  // disk-space nit for the next GC sweep, not a reason to report failure.
  for (const name of uploadNames) {
    try {
      deleteUpload(client.id, name);
    } catch (err) {
      console.warn(`Не удалось удалить загруженный файл ${name} после публикации:`, err);
    }
  }

  clearDraft(db, client.id, collectionName);
  return { value: publishedValue };
}
