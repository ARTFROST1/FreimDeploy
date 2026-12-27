import { Hono } from 'hono';
import { z } from 'zod/v3';
import { zValidator } from '../lib/validator.js';
import type { DbClient } from '../db/client.js';
import {
  provisionClient,
  assertContentSchemaExists,
  ContentSchemaMissingError,
  DuplicateEmailError,
  InvalidContentRootError,
  listClients,
  resetClientPassword,
  updateClientSiteUrl,
  updateClientContentRoot,
  deleteClient,
} from '../services/provision-service.js';
import { getClientById } from '../services/client-service.js';
import { revokeAllForClient } from '../services/session-service.js';
import { passwordField, WeakPasswordError } from '../lib/password-policy.js';

type Env = { Variables: { db: DbClient } };

const provisionSchema = z.object({
  email: z.string().email(),
  // Was `z.string().min(1)` on both paths — the audit's «нет политики пароля
  // вообще». The zod field is the early, nicely-reported copy; the authority is
  // `assertPasswordAcceptable` inside the service, which also covers the CLI.
  password: passwordField,
  // rename-frozen: these three field names are the wire contract with the panel,
  // which ships and updates on its own schedule (cms-service.ts builds this body).
  // Rename them here and provisioning breaks for every panel older than the
  // portal — a validation error on the client's very first login setup.
  frostdeployBaseUrl: z.string().min(1),
  frostdeployProjectId: z.string().min(1),
  frostdeployApiKey: z.string().min(1),
  githubPat: z.string().min(1),
  repoOwner: z.string().min(1),
  repoName: z.string().min(1),
  branch: z.string().min(1),
  // CMS-F1: подкаталог сайта в монорепе (rootDir web-сервиса). Ранняя мягкая
  // проверка; авторитет — normalizeContentRoot в provision-service (CLI-путь).
  contentRoot: z.string().max(256).nullish(),
  siteUrl: z.string().url(),
});

const passwordSchema = z.object({
  password: passwordField,
});

/**
 * Новый адрес сайта клиента. `z.string().url()` — та же проверка, что у
 * `siteUrl` в provisionSchema; нормализация до origin живёт в сервисе, чтобы
 * два пути записи не разошлись.
 */
const siteUrlSchema = z.object({
  siteUrl: z.string().url(),
});

/**
 * Новый подкаталог сайта в репозитории. `null` — сайт переехал в корень репо;
 * та же мягкая проверка, что у `contentRoot` в provisionSchema, авторитет —
 * `normalizeContentRoot` в сервисе (общий с провижном и CLI).
 */
const contentRootSchema = z.object({
  contentRoot: z.string().max(256).nullable(),
});

/** Loopback-only admin API (see middleware/admin-auth.ts) that the panel calls to provision a portal client. */
export function createAdminRouter(encryptionKey: string) {
  const app = new Hono<Env>();

  app.post('/clients', zValidator('json', provisionSchema), async (c) => {
    const input = c.req.valid('json');
    const db = c.get('db');

    try {
      // §5.3(б): ДО записи клиента — сайт вообще умеет в CMS? Один GET тем же
      // PAT'ом. Без него клиент сайта без `content.schema.json` (или с чужим
      // подкаталогом) провижнился «успешно» и узнавал правду на первом экране
      // редактора. См. `assertContentSchemaExists` — падаем только на 404.
      await assertContentSchemaExists(input);
      const result = await provisionClient(db, encryptionKey, input);
      return c.json({ success: true, data: result }, 201);
    } catch (err) {
      if (err instanceof ContentSchemaMissingError) {
        return c.json(
          { success: false, error: { code: 'CONTENT_SCHEMA_MISSING', message: err.message } },
          400,
        );
      }
      if (err instanceof DuplicateEmailError) {
        return c.json({ success: false, error: { code: 'CONFLICT', message: err.message } }, 409);
      }
      // Belt-and-braces: the zod schema above already rejects a weak password,
      // but the service check is the authority and must not surface as a 500 if
      // the two ever drift apart.
      if (err instanceof WeakPasswordError) {
        return c.json(
          { success: false, error: { code: 'WEAK_PASSWORD', message: err.message } },
          400,
        );
      }
      if (err instanceof InvalidContentRootError) {
        return c.json(
          { success: false, error: { code: 'INVALID_CONTENT_ROOT', message: err.message } },
          400,
        );
      }
      throw err;
    }
  });

  app.get('/clients', (c) => {
    const db = c.get('db');
    return c.json({ success: true, data: listClients(db) });
  });

  app.patch('/clients/:id/password', zValidator('json', passwordSchema), async (c) => {
    const db = c.get('db');
    const id = c.req.param('id');
    const { password } = c.req.valid('json');

    let result: Awaited<ReturnType<typeof resetClientPassword>>;
    try {
      result = await resetClientPassword(db, id, password);
    } catch (err) {
      if (err instanceof WeakPasswordError) {
        return c.json(
          { success: false, error: { code: 'WEAK_PASSWORD', message: err.message } },
          400,
        );
      }
      throw err;
    }

    if (!result) {
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: `No client with id ${id}` } },
        404,
      );
    }
    return c.json({ success: true, data: result });
  });

  /**
   * PATCH /clients/:id/site-url — переселение сайта клиента на новый адрес.
   *
   * Нужен смене домена платформы: платформенный адрес каждого проекта
   * переезжает, а портал хранит его копией и вывести сам не может. Пароль,
   * ключи и живые сессии не трогаются — см. updateClientSiteUrl.
   */
  app.patch('/clients/:id/site-url', zValidator('json', siteUrlSchema), (c) => {
    const db = c.get('db');
    const id = c.req.param('id');
    const { siteUrl } = c.req.valid('json');

    const updated = updateClientSiteUrl(db, id, siteUrl);
    if (!updated) {
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: `No client with id ${id}` } },
        404,
      );
    }
    return c.json({ success: true, data: updated });
  });

  /**
   * PATCH /clients/:id/content-root — переезд сайта клиента в другой
   * подкаталог репозитория (rootDir web-сервиса сменился в панели).
   *
   * Тот же узкий контракт, что у site-url выше: пароль, ключи и живые сессии
   * не трогаются. До этого роута смена rootDir ломала клиента молча — все пути
   * GitHub уходили мимо, — и лечилась только отзывом и повторной выдачей
   * доступа. См. `updateClientContentRoot`.
   */
  app.patch('/clients/:id/content-root', zValidator('json', contentRootSchema), (c) => {
    const db = c.get('db');
    const id = c.req.param('id');
    const { contentRoot } = c.req.valid('json');

    let updated: ReturnType<typeof updateClientContentRoot>;
    try {
      updated = updateClientContentRoot(db, id, contentRoot);
    } catch (err) {
      if (err instanceof InvalidContentRootError) {
        return c.json(
          { success: false, error: { code: 'INVALID_CONTENT_ROOT', message: err.message } },
          400,
        );
      }
      throw err;
    }

    if (!updated) {
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: `No client with id ${id}` } },
        404,
      );
    }
    return c.json({ success: true, data: updated });
  });

  /**
   * DELETE /clients/:id/sessions — kick a client off every device, without
   * touching their password. The incident-response verb the portal previously
   * did not have at all: the only working revocation was deleting the client
   * (audit H-9).
   */
  app.delete('/clients/:id/sessions', (c) => {
    const db = c.get('db');
    const id = c.req.param('id');

    if (!getClientById(db, id)) {
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: `No client with id ${id}` } },
        404,
      );
    }

    const revoked = revokeAllForClient(db, id);
    return c.json({ success: true, data: { revokedSessions: revoked } });
  });

  app.delete('/clients/:id', async (c) => {
    const db = c.get('db');
    const id = c.req.param('id');

    const deleted = deleteClient(db, id);
    if (!deleted) {
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: `No client with id ${id}` } },
        404,
      );
    }
    return c.json({ success: true, data: { deleted: true } });
  });

  return app;
}
