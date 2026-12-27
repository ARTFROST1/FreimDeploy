import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import type { DbClient } from '../db/client.js';
import { getClientById } from '../services/client-service.js';
import {
  fetchContentSchema,
  validateCollectionValue,
  formatValidationSummary,
  ContentValidationError,
  ImageMissingError,
  InvalidContractError,
  saveDraft,
  getDraft,
  publishCollection,
  readCollectionValue,
  SRC_ASSETS_ROOT,
  PUBLIC_ROOT,
} from '../services/content-service.js';
import { triggerRedeploy, fetchDeployStatus } from '../services/frostdeploy-client.js';
import { fetchSitePages } from '../services/site-pages-service.js';
import {
  getBinaryFileContents,
  withContentRoot,
  GithubNotFoundError,
  AssetTooLargeError,
  MAX_ASSET_BYTES,
} from '../lib/github-content.js';
import { decrypt } from '../lib/crypto.js';
import { mapLimit } from '../lib/map-limit.js';

type Env = { Variables: { db: DbClient; clientId: string } };

/** Тот же потолок, что у листинга entries (LISTING_CONCURRENCY): burst к
 *  GitHub при батч-загрузке всех коллекций ограничен шестью запросами. */
const BATCH_CONCURRENCY = 6;

export function createContentRouter(encryptionKey: string) {
  const app = new Hono<Env>();

  // CMS-F5: редактор грузил N коллекций последовательными GET /:collection —
  // N HTTP-запросов × (схема + файл) давали 10+ секунд спиннера. Батч отдаёт
  // все коллекции разом: одна (кэшированная) схема, чтения файлов — с
  // ограниченной параллельностью, черновики из SQLite подменяют живые
  // значения без похода в GitHub. GET /:collection ниже остаётся — точечные
  // перезагрузки и старые вкладки продолжают работать.
  app.get('/', async (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Неизвестный клиент' } },
        401,
      );
    }

    try {
      const schemaDoc = await fetchContentSchema(client, encryptionKey);
      const names = Object.keys(schemaDoc.collections);
      const pat = decrypt(client.githubPatEncrypted, encryptionKey);

      const entries = await mapLimit(names, BATCH_CONCURRENCY, async (name) => {
        const collection = schemaDoc.collections[name]!;
        const draft = getDraft(db, client.id, name);
        let value: unknown = draft;
        if (draft === null) {
          // Пакет 1 (2026-08-19): чтение идёт через кэш значений (60 с,
          // сброс на публикации) — повторный вход в редактор больше не
          // перечитывает все файлы сайта из GitHub.
          const content = await readCollectionValue(client, pat, collection.filePath);
          const parsed = JSON.parse(content);
          value =
            collection.kind === 'singleton' && collection.singletonKey
              ? parsed[collection.singletonKey]
              : parsed;
        }
        return [
          name,
          {
            kind: collection.kind,
            schema: collection.itemSchema,
            value,
            hasDraft: draft !== null,
            // CMS-F7: лимит длины коллекции нужен фронту, чтобы не давать
            // добавить сверх него; сервер всё равно проверяет сам.
            maxItems: collection.maxItems,
          },
        ] as const;
      });

      return c.json({ success: true, data: Object.fromEntries(entries) });
    } catch (err) {
      // Как у GET /:collection ниже: upstream-текст (GitHub) — оракул путей и
      // состояния PAT, наружу только фиксированный RU-код.
      console.error('batch collections load failed:', err);
      return c.json(
        {
          success: false,
          error: {
            code: 'COLLECTION_LOAD_FAILED',
            message: 'Не удалось загрузить коллекции — попробуйте позже',
          },
        },
        502,
      );
    }
  });

  app.get('/:collection', async (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Неизвестный клиент' } },
        401,
      );
    }

    const name = c.req.param('collection');
    try {
      const schemaDoc = await fetchContentSchema(client, encryptionKey);
      if (!Object.hasOwn(schemaDoc.collections, name)) {
        return c.json(
          { success: false, error: { code: 'NOT_FOUND', message: 'Неизвестная коллекция' } },
          404,
        );
      }
      const collection = schemaDoc.collections[name]!;

      const draft = getDraft(db, client.id, name);
      let liveValue: unknown = draft;
      if (draft === null) {
        const pat = decrypt(client.githubPatEncrypted, encryptionKey);
        // Тот же кэш значений, что и у батча выше (пакет 1).
        const content = await readCollectionValue(client, pat, collection.filePath);
        const parsed = JSON.parse(content);
        liveValue =
          collection.kind === 'singleton' && collection.singletonKey
            ? parsed[collection.singletonKey]
            : parsed;
      }

      return c.json({
        success: true,
        data: {
          kind: collection.kind,
          schema: collection.itemSchema,
          value: liveValue,
          hasDraft: draft !== null,
          maxItems: collection.maxItems,
        },
      });
    } catch (err) {
      // NEVER forward `err.message`. Upstream here means GitHub (or a JSON
      // parse of its response), and its messages are an oracle for repository
      // paths, branch names and PAT state — the audit's «Тексты ошибок
      // GitHub/FrostDeploy пересылаются дословно». Same pattern the asset route
      // below already uses: log the detail server-side, answer with a fixed RU
      // message under a distinct code so the SPA can still tell the failures
      // apart.
      console.error('fetchContentSchema/getFileContents failed:', err);
      return c.json(
        {
          success: false,
          error: {
            code: 'COLLECTION_LOAD_FAILED',
            message: 'Не удалось загрузить коллекцию — попробуйте позже',
          },
        },
        502,
      );
    }
  });

  app.put('/:collection', async (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Неизвестный клиент' } },
        401,
      );
    }

    const name = c.req.param('collection');
    try {
      const schemaDoc = await fetchContentSchema(client, encryptionKey);
      if (!Object.hasOwn(schemaDoc.collections, name)) {
        return c.json(
          { success: false, error: { code: 'NOT_FOUND', message: 'Неизвестная коллекция' } },
          404,
        );
      }
      const collection = schemaDoc.collections[name]!;

      // Mi3 (re-review): a malformed JSON body is a client 400, not a server
      // fault — parse it in its own try so a `SyntaxError` becomes
      // BAD_REQUEST (matching entries.ts's `parseWriteBody`) instead of
      // falling through to the generic 502 COLLECTION_SAVE_FAILED below.
      let body: { value: unknown };
      try {
        body = (await c.req.json()) as { value: unknown };
      } catch {
        return c.json(
          { success: false, error: { code: 'BAD_REQUEST', message: 'Некорректное тело запроса' } },
          400,
        );
      }
      const validation = validateCollectionValue(
        collection.itemSchema,
        collection.kind,
        body.value,
        false,
        collection.maxItems,
      );
      if (!validation.ok) {
        return c.json(
          {
            success: false,
            error: {
              code: 'VALIDATION',
              message: formatValidationSummary(validation.errors.length),
              fields: validation.errors,
            },
          },
          400,
        );
      }

      saveDraft(db, client.id, name, body.value);
      return c.json({ success: true, data: { saved: true } });
    } catch (err) {
      // M1 (deep-hunt): `validateCollectionValue` now throws
      // `InvalidContractError` for a schema whose `pattern` is a ReDoS
      // vector — this handler had NO try/catch at all before that became
      // possible, which would have surfaced as a bare Hono 500 (no
      // `{success:false,error}` envelope) instead of an honest 4xx. Also
      // now covers `fetchContentSchema`'s own GitHub read, same "never
      // forward the upstream message" reasoning GET above already follows.
      if (err instanceof InvalidContractError) {
        return c.json(
          { success: false, error: { code: 'INVALID_CONTRACT', message: err.message } },
          422,
        );
      }
      console.error('PUT /:collection failed:', err);
      return c.json(
        {
          success: false,
          error: {
            code: 'COLLECTION_SAVE_FAILED',
            message: 'Не удалось сохранить черновик — попробуйте позже',
          },
        },
        502,
      );
    }
  });

  app.post('/:collection/publish', async (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Неизвестный клиент' } },
        401,
      );
    }

    const name = c.req.param('collection');
    let value: unknown;
    try {
      ({ value } = await publishCollection(db, client, name, encryptionKey));
    } catch (err) {
      if (err instanceof ContentValidationError) {
        return c.json(
          {
            success: false,
            error: { code: 'VALIDATION', message: err.message, fields: err.fields },
          },
          400,
        );
      }
      if (err instanceof ImageMissingError) {
        return c.json(
          { success: false, error: { code: 'IMAGE_MISSING', message: err.message } },
          400,
        );
      }
      // M1 (deep-hunt): same mapping as PUT /:collection above — a
      // ReDoS-vector `pattern` in the client's own content.schema.json.
      if (err instanceof InvalidContractError) {
        return c.json(
          { success: false, error: { code: 'INVALID_CONTRACT', message: err.message } },
          422,
        );
      }
      // Same reasoning as GET above — the message would be GitHub's. The
      // "нет несохранённых изменений" case is the one legitimately-client-facing
      // error `publishCollection` throws as a plain Error, so it is matched
      // explicitly rather than by leaking every message to catch it.
      if (err instanceof Error && err.message.startsWith('Нет несохранённых изменений')) {
        return c.json(
          { success: false, error: { code: 'NOTHING_TO_PUBLISH', message: err.message } },
          400,
        );
      }
      console.error('publishCollection failed:', err);
      return c.json(
        {
          success: false,
          error: {
            code: 'PUBLISH_FAILED',
            message: 'Не удалось опубликовать — попробуйте позже',
          },
        },
        502,
      );
    }

    // Content is already published at this point (committed to GitHub, draft
    // cleared) — a redeploy failure here must NOT surface as a publish
    // failure, or the frontend will retry and create a duplicate commit.
    try {
      const redeploy = await triggerRedeploy(client, encryptionKey);
      return c.json({ success: true, data: { value, redeploy } });
    } catch (err) {
      // The content IS published; only the rebuild trigger failed. The reason is
      // a FrostDeploy panel API string — same leak class as above — so the
      // client gets a fixed message and the operator gets the detail.
      console.error('triggerRedeploy failed after a successful publish:', err);
      return c.json({
        success: true,
        data: {
          value,
          redeploy: null,
          redeployError: 'Не удалось запустить пересборку — сайт обновится позже',
        },
      });
    }
  });

  return app;
}

// Registry key from an image field's value: the path below `src/assets/`,
// without a leading slash. Same extension whitelist as upload (upload-service
// EXT_RE).
const ASSET_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*\.(?:png|jpe?g|webp|svg)$/;
const CONTENT_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

/**
 * CMS-F5: серверная память «ключ → ETag» на 5 минут. До неё 304 стоил
 * ПОЛНОГО скачивания файла из GitHub (до MAX_ASSET_BYTES = 10 МБ) — sha
 * считался по байтам заново на каждую ревалидацию каждой миниатюры. Теперь
 * повторный If-None-Match, совпавший с запомненным ETag, отвечает 304 не
 * трогая GitHub. Окно устаревания то же, что и раньше обещал Cache-Control
 * (см. TRUST BOUNDARY выше): вручную заменённый под тем же именем файл
 * доедет до формы максимум за 5 минут.
 */
const ASSET_ETAG_TTL_MS = 5 * 60_000;
const ASSET_ETAG_CACHE_MAX = 2000;
const assetEtagCache = new Map<string, { etag: string; at: number }>();

/** Для тестов. */
export function clearAssetEtagCache(): void {
  assetEtagCache.clear();
}

function rememberAssetEtag(key: string, etag: string): void {
  // Map хранит порядок вставки — при переполнении выбрасывается самый старый.
  if (assetEtagCache.size >= ASSET_ETAG_CACHE_MAX) {
    const oldest = assetEtagCache.keys().next().value;
    if (oldest !== undefined) assetEtagCache.delete(oldest);
  }
  assetEtagCache.set(key, { etag, at: Date.now() });
}

/** Имена из upload-service — всегда `<uuid>.<ext>`: содержимое под таким
 *  ключом иммутабельно по построению, ему можно год браузерного кэша.
 *  «Человеческие» ключи (закоммиченные руками) остаются на 300 секундах. */
const UUID_BASENAME_RE =
  /(?:^|\/)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z]+$/i;

function assetCacheControl(key: string): string {
  return UUID_BASENAME_RE.test(key)
    ? 'private, max-age=31536000, immutable'
    : 'private, max-age=300';
}

/**
 * GET /api/content/asset?key=cms/<uuid>.png — preview of an image that lives
 * under `src/assets/**` in the client's repository.
 *
 * WHY. Since images moved into `src/assets` (astro:assets: resize, webp,
 * srcset), a field's value is a REGISTRY KEY, not a URL: the real address is
 * produced by the build (`/_astro/<hash>.webp`), and the portal has no way to
 * know it. The old `${siteUrl}${value}` thumbnail scheme in the form no
 * longer works for such values. This also fixes a long-standing wart: the
 * thumbnail of a just-published image used to appear only after the site was
 * rebuilt and redeployed — here we read straight from the repository, where
 * the image lands BEFORE the JSON is committed.
 *
 * TRUST BOUNDARY. Only the client's own session (session-auth on mount),
 * only their own PAT, only paths under `src/assets/` with a whitelisted
 * extension — an arbitrary repository file cannot be pulled through this
 * endpoint. ETag is the sha1 of the bytes (GitHub's raw representation
 * doesn't return a sha); the cache is private for 5 minutes: files are
 * immutable by uuid, and a manually-replaced asset will show up in the form
 * within 5 minutes at most.
 */
export function createAssetRouter(encryptionKey: string) {
  const app = new Hono<Env>();

  app.get('/', async (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Неизвестный клиент' } },
        401,
      );
    }

    const key = c.req.query('key') ?? '';
    // CMS-F20: второй корень. Значение картинки, начинающееся со слэша
    // (`/images/placeholder.svg`), живёт в `public/`, а не в `src/assets`.
    // Раньше портал вёл на него по адресу САЙТА клиента — чужой источник, и
    // собственный CSP портала (`img-src 'self' data: blob:`) такую загрузку
    // запрещал: на этом стенде отваливалась заглушка «нет фото», а на сайте,
    // который держит фото товаров в `public/` (обычная практика Astro),
    // отвалились бы ВСЕ миниатюры каталога разом.
    //
    // Расширять CSP не пришлось: `public/` — тот же репозиторий того же
    // клиента, и граница эндпоинта («своя сессия, свой PAT, разрешённое
    // расширение, произвольный файл не вытащить») держится ровно так же —
    // добавился один ЯВНЫЙ префикс, а не свобода указывать путь.
    const rootParam = c.req.query('root') ?? 'assets';
    if (rootParam !== 'assets' && rootParam !== 'public') {
      return c.json(
        { success: false, error: { code: 'BAD_REQUEST', message: 'Некорректный путь картинки' } },
        400,
      );
    }
    const assetRoot = rootParam === 'public' ? PUBLIC_ROOT : SRC_ASSETS_ROOT;

    const badKey = !ASSET_KEY_RE.test(key) || key.split('/').some((segment) => segment === '..');
    if (badKey) {
      return c.json(
        { success: false, error: { code: 'BAD_REQUEST', message: 'Некорректный путь картинки' } },
        400,
      );
    }

    const ext = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
    const cacheControl = assetCacheControl(key);

    // CMS-F5: 304 из памяти — без GitHub. Ключ памяти включает clientId:
    // одинаковый key двух клиентов — это разные репозитории. И корень
    // (CMS-F20): `src/assets/logo.png` и `public/logo.png` — разные файлы,
    // без корня в ключе второй отдавал бы 304 с ETag первого.
    const etagCacheKey = `${client.id}:${assetRoot}:${key}`;
    const remembered = assetEtagCache.get(etagCacheKey);
    const inm = c.req.header('If-None-Match');
    if (
      inm &&
      remembered &&
      remembered.etag === inm &&
      Date.now() - remembered.at < ASSET_ETAG_TTL_MS
    ) {
      return new Response(null, {
        status: 304,
        headers: { ETag: remembered.etag, 'Cache-Control': cacheControl },
      });
    }

    const pat = decrypt(client.githubPatEncrypted, encryptionKey);

    let bytes: Buffer;
    try {
      bytes = await getBinaryFileContents(
        client.repoOwner,
        client.repoName,
        // Ключ — site-root-относительный (`<корень>/<key>`, где корень —
        // `src/assets` или, для картинок из public/, `public`; см. CMS-F20
        // выше); подкаталог монорепы добавляется на границе вызова (CMS-F1).
        withContentRoot(client.contentRoot, `${assetRoot}/${key}`),
        client.branch,
        pat,
        MAX_ASSET_BYTES,
      );
    } catch (err) {
      if (err instanceof GithubNotFoundError) {
        return c.json(
          { success: false, error: { code: 'NOT_FOUND', message: 'Картинка не найдена' } },
          404,
        );
      }
      if (err instanceof AssetTooLargeError) {
        return c.json(
          { success: false, error: { code: 'TOO_LARGE', message: 'Файл слишком большой' } },
          413,
        );
      }
      // Not a bad request from the client — the key was valid, the GitHub
      // call itself failed (expired/revoked PAT, rate limit, network
      // timeout). Never forward `err.message` to the client: it's an
      // untranslated, technical GitHub API string, and reporting it under
      // BAD_REQUEST would also falsely blame the request. Log details
      // server-side instead, same pattern as `saveUpload` failures in
      // routes/upload.ts.
      console.error('getBinaryFileContents failed:', err);
      return c.json(
        {
          success: false,
          error: {
            code: 'ASSET_FETCH_FAILED',
            message: 'Не удалось загрузить картинку — попробуйте позже',
          },
        },
        502,
      );
    }

    // ETag is computed here ourselves: GitHub's raw representation doesn't
    // return the blob's sha.
    const etag = `"${createHash('sha1').update(bytes).digest('hex')}"`;
    rememberAssetEtag(etagCacheKey, etag);
    if (inm === etag) {
      return new Response(null, {
        status: 304,
        headers: { ETag: etag, 'Cache-Control': cacheControl },
      });
    }

    // Return a raw Response rather than c.body(): Hono's body type is
    // string | ArrayBuffer | ReadableStream, none of which a Buffer satisfies
    // directly. `Uint8Array.from` gives a plain view BodyInit accepts without
    // an `any` cast.
    return new Response(Uint8Array.from(bytes), {
      status: 200,
      headers: {
        'Content-Type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
        'Cache-Control': cacheControl,
        ETag: etag,
      },
    });
  });

  return app;
}

export function createDeployStatusRouter(encryptionKey: string) {
  const app = new Hono<Env>();

  app.get('/', async (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Неизвестный клиент' } },
        401,
      );
    }
    try {
      const status = await fetchDeployStatus(client, encryptionKey);
      return c.json({ success: true, data: status });
    } catch (err) {
      console.error('fetchDeployStatus failed:', err);
      return c.json(
        {
          success: false,
          error: {
            code: 'DEPLOY_STATUS_FAILED',
            message: 'Не удалось получить статус сборки — попробуйте позже',
          },
        },
        502,
      );
    }
  });

  return app;
}

/** GET /api/me — who am I + which site do I edit (drives the iframe + origin check). */
export function createMeRouter(encryptionKey: string) {
  const app = new Hono<Env>();

  app.get('/', (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Неизвестный клиент' } },
        401,
      );
    }
    return c.json({ success: true, data: { email: client.email, siteUrl: client.siteUrl } });
  });

  // GET /api/me/schema — the full content.schema.json document, so the
  // frontend renders forms and maps overlay paths without a GitHub token.
  app.get('/schema', async (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Неизвестный клиент' } },
        401,
      );
    }
    try {
      const doc = await fetchContentSchema(client, encryptionKey);
      return c.json({ success: true, data: doc });
    } catch (err) {
      console.error('fetchContentSchema failed:', err);
      return c.json(
        {
          success: false,
          error: {
            code: 'SCHEMA_LOAD_FAILED',
            message: 'Не удалось загрузить схему контента — попробуйте позже',
          },
        },
        502,
      );
    }
  });

  // GET /api/me/pages — the site's pages and which page each editable field
  // renders on, derived server-side from the site's public sitemap + HTML (see
  // site-pages-service). Drives the toolbar page picker and cross-page field
  // focus reliably, without depending on the in-iframe overlay reporting them.
  app.get('/pages', async (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Неизвестный клиент' } },
        401,
      );
    }
    // Best-effort: a site with no reachable sitemap still yields { pages: ['/'],
    // fieldPages: {} }, so the editor degrades to same-page behaviour rather
    // than erroring.
    const data = await fetchSitePages(client.siteUrl);
    return c.json({ success: true, data });
  });

  return app;
}
