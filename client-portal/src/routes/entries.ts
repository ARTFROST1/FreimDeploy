import { Hono, type Context } from 'hono';
import type { DbClient } from '../db/client.js';
import { getClientById, type PortalClient } from '../services/client-service.js';
import { fetchContentSchema } from '../services/content-service.js';
import {
  getEntriesContract,
  listEntries,
  readEntry,
  writeEntry,
  deleteEntry,
  EntryValidationError,
  NotFoundError,
  InvalidContractError,
} from '../services/entries-service.js';
import { GithubConflictError } from '../lib/github-content.js';
import { triggerRedeploy } from '../services/frostdeploy-client.js';

type Env = { Variables: { db: DbClient; clientId: string } };

const REDEPLOY_ERROR_MESSAGE = 'Не удалось запустить пересборку — сайт обновится позже';

function unauthorized(c: Context<Env>) {
  return c.json(
    { success: false, error: { code: 'UNAUTHORIZED', message: 'Неизвестный клиент' } },
    401,
  );
}

/** Same "неизвестная коллекция" 404 the content router uses (routes/content.ts)
 *  — also covers a name that names a `collections`-kind (JSON) collection
 *  instead of an `entries`-kind one, since `getEntriesContract` never looks
 *  at `schemaDoc.collections`. */
function unknownCollection(c: Context<Env>) {
  return c.json(
    { success: false, error: { code: 'NOT_FOUND', message: 'Неизвестная коллекция' } },
    404,
  );
}

/**
 * Maps every error entries-service.ts's CRUD functions can throw to the
 * envelope shape the SPA expects — mirrors routes/content.ts's own mapping
 * (VALIDATION/fields for a bad draft, a fixed message for anything upstream)
 * plus the two error classes that are new to entries: `NotFoundError` (a slug
 * that doesn't address a file) and `InvalidContractError` (R-4: a corrupt
 * `content.schema.json` entries stanza). Never forwards a raw upstream
 * message for the unmapped case — same "GitHub messages are an oracle" reason
 * routes/content.ts logs and substitutes a fixed RU string.
 */
function handleEntriesError(c: Context<Env>, err: unknown, logLabel: string) {
  if (err instanceof EntryValidationError) {
    return c.json(
      { success: false, error: { code: 'VALIDATION', message: err.message, fields: err.fields } },
      400,
    );
  }
  if (err instanceof NotFoundError) {
    return c.json({ success: false, error: { code: 'NOT_FOUND', message: err.message } }, 404);
  }
  if (err instanceof GithubConflictError) {
    return c.json({ success: false, error: { code: 'CONFLICT', message: err.message } }, 409);
  }
  if (err instanceof InvalidContractError) {
    return c.json(
      { success: false, error: { code: 'INVALID_CONTRACT', message: err.message } },
      422,
    );
  }
  console.error(`${logLabel}:`, err);
  return c.json(
    {
      success: false,
      error: {
        code: 'ENTRIES_FAILED',
        message: 'Не удалось выполнить операцию — попробуйте позже',
      },
    },
    502,
  );
}

/**
 * Fires `triggerRedeploy` after a successful write/delete and folds the
 * result into `data` — same "never fail the response over a redeploy
 * failure" contract routes/content.ts's `/publish` uses: content is already
 * committed at this point, so a rebuild-trigger failure surfaces as
 * `redeployError` in an otherwise-200 response, not a 5xx that would make the
 * frontend retry and duplicate the commit.
 */
async function withRedeploy(
  c: Context<Env>,
  client: PortalClient,
  encryptionKey: string,
  data: Record<string, unknown>,
) {
  try {
    const redeploy = await triggerRedeploy(client, encryptionKey);
    return c.json({ success: true, data: { ...data, redeploy } });
  } catch (err) {
    console.error('triggerRedeploy failed after a successful entries write:', err);
    return c.json({
      success: true,
      data: { ...data, redeploy: null, redeployError: REDEPLOY_ERROR_MESSAGE },
    });
  }
}

interface WriteBody {
  frontmatter?: Record<string, unknown>;
  body?: string;
  sha?: string;
}

/**
 * `c.req.json()` throws a raw `SyntaxError` on malformed JSON, and Hono has
 * no envelope for that — left uncaught it becomes a bare-text 500, not the
 * `{success:false,error}` shape every other failure in this router (and the
 * rest of the portal's API) returns. Parsed once here so both PUT handlers
 * get the same 400 instead of duplicating the try/catch.
 */
async function parseWriteBody(c: Context<Env>): Promise<WriteBody | Response> {
  try {
    return (await c.req.json()) as WriteBody;
  } catch {
    return c.json(
      { success: false, error: { code: 'BAD_REQUEST', message: 'Некорректное тело запроса' } },
      400,
    );
  }
}

export function createEntriesRouter(encryptionKey: string) {
  const app = new Hono<Env>();

  // GET /:collection — { entries, contract: { label, routeBase, body } }.
  // The full itemSchema is deliberately NOT repeated here — the SPA already
  // gets it from GET /api/me/schema (the whole content.schema.json document);
  // this only carries the display bits a list screen needs.
  app.get('/:collection', async (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) return unauthorized(c);

    const name = c.req.param('collection');
    try {
      const schemaDoc = await fetchContentSchema(client, encryptionKey);
      const contract = getEntriesContract(schemaDoc, name);
      if (!contract) return unknownCollection(c);

      const entries = await listEntries(client, encryptionKey, name);
      return c.json({
        success: true,
        data: {
          entries,
          contract: { label: contract.label, routeBase: contract.routeBase, body: contract.body },
        },
      });
    } catch (err) {
      return handleEntriesError(c, err, 'listEntries failed');
    }
  });

  // GET /:collection/:slug — EntryDetail as `data`.
  app.get('/:collection/:slug', async (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) return unauthorized(c);

    const name = c.req.param('collection');
    const slug = c.req.param('slug');
    try {
      const schemaDoc = await fetchContentSchema(client, encryptionKey);
      if (!getEntriesContract(schemaDoc, name)) return unknownCollection(c);

      const entry = await readEntry(client, encryptionKey, name, slug);
      return c.json({ success: true, data: entry });
    } catch (err) {
      return handleEntriesError(c, err, 'readEntry failed');
    }
  });

  // PUT /:collection — create. No `sha` required (there is nothing to
  // conflict with yet).
  app.put('/:collection', async (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) return unauthorized(c);

    const name = c.req.param('collection');
    const parsed = await parseWriteBody(c);
    if (parsed instanceof Response) return parsed;
    const { frontmatter = {}, body = '' } = parsed;

    try {
      const schemaDoc = await fetchContentSchema(client, encryptionKey);
      if (!getEntriesContract(schemaDoc, name)) return unknownCollection(c);

      const { slug: resultSlug } = await writeEntry(
        client,
        encryptionKey,
        name,
        null,
        frontmatter,
        body,
      );
      if (frontmatter['draft'] === true) {
        return c.json({ success: true, data: { slug: resultSlug } });
      }
      return await withRedeploy(c, client, encryptionKey, { slug: resultSlug });
    } catch (err) {
      return handleEntriesError(c, err, 'writeEntry (create) failed');
    }
  });

  // PUT /:collection/:slug — update. R-1 (Task 7 review): a missing `sha`
  // must be a hard 400, not a silent last-write-wins overwrite — checked
  // before any network call, same "cheap checks first" ordering writeEntry
  // itself already follows.
  //
  // Redeploy rule (final review B2) DELIBERATELY differs from create's: an
  // update ALWAYS redeploys, even when `frontmatter.draft === true` —
  // because draft:true on an UPDATE means "unpublish this", which is exactly
  // as build-relevant as publishing it (the page must stop existing on the
  // live site). Skipping redeploy here — the bug this fixes — left a
  // just-unpublished product live on the site indefinitely. The one no-op
  // cost this accepts: saving an already-draft item again (still draft, no
  // publish state actually changed) also redeploys, a wasted rebuild — cheap
  // and safe compared to a stale published page.
  app.put('/:collection/:slug', async (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) return unauthorized(c);

    const name = c.req.param('collection');
    const slug = c.req.param('slug');
    const parsed = await parseWriteBody(c);
    if (parsed instanceof Response) return parsed;
    const { frontmatter = {}, body = '', sha } = parsed;

    if (sha === undefined) {
      return c.json(
        {
          success: false,
          error: {
            code: 'SHA_REQUIRED',
            message: 'Не хватает версии записи — обновите список и попробуйте ещё раз',
          },
        },
        400,
      );
    }

    try {
      const schemaDoc = await fetchContentSchema(client, encryptionKey);
      if (!getEntriesContract(schemaDoc, name)) return unknownCollection(c);

      const { slug: resultSlug } = await writeEntry(
        client,
        encryptionKey,
        name,
        slug,
        frontmatter,
        body,
        sha,
      );
      // Always redeploy on update — see the comment above this handler for
      // why this must NOT skip redeploy for draft:true (unpublish) the way
      // create does.
      return await withRedeploy(c, client, encryptionKey, { slug: resultSlug });
    } catch (err) {
      return handleEntriesError(c, err, 'writeEntry (update) failed');
    }
  });

  // DELETE /:collection/:slug — always redeploys on success: the entry is
  // gone from the repo regardless of whatever `draft` value its frontmatter
  // last held, so there is no "was it published" branch here like PUT has.
  //
  // `?sha=` (§5.3) — версия, которую видел удаляющий. НЕОБЯЗАТЕЛЬНА: контракт
  // Task 8 её не требовал, и вызов без неё обязан работать по-прежнему (иначе
  // ломается уже выкаченный клиент). Передана — расхождение с листингом
  // становится 409 CONFLICT вместо тихого удаления чужой версии. Query, а не
  // тело: DELETE с телом браузерный fetch отправляет, но эта форма запроса
  // ломается на всякой промежуточной железке, а sha не секрет.
  app.delete('/:collection/:slug', async (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) return unauthorized(c);

    const name = c.req.param('collection');
    const slug = c.req.param('slug');
    const sha = c.req.query('sha');
    try {
      const schemaDoc = await fetchContentSchema(client, encryptionKey);
      if (!getEntriesContract(schemaDoc, name)) return unknownCollection(c);

      await deleteEntry(client, encryptionKey, name, slug, sha);
      return await withRedeploy(c, client, encryptionKey, { deleted: true });
    } catch (err) {
      return handleEntriesError(c, err, 'deleteEntry failed');
    }
  });

  return app;
}
