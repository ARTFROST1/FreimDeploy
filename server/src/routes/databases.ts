import { Readable } from 'node:stream';
import { Hono } from 'hono';
import type { DbClient } from '@fd/db';
import {
  deleteDatabaseSchema,
  pgRestoreDryRunSchema,
  pgRestoreSchema,
  rotateDatabasePasswordSchema,
} from '@fd/shared';
import { zValidator } from '../lib/validator.js';
import { requirePermission, requireUser } from '../middleware/permissions.js';
import { getClientIp } from '../middleware/ip-whitelist.js';
import { recordAudit, AUDIT_EVENTS } from '../services/audit-service.js';
import { getUserById } from '../services/user-service.js';
import { verifyPassword } from '../lib/crypto.js';
import { makePrivateKeyResolver } from '../services/ssh-key-service.js';
import { getProject } from '../services/project-service.js';
import {
  DatabaseServiceError,
  checkDatabaseHealth,
  createDatabase,
  dropDatabase,
  openDatabaseDump,
  getDatabase,
  rotateDatabasePassword,
  type EnvKeptReason,
} from '../services/database-service.js';
import { planPgRestore, runPgRestore } from '../services/database-restore.js';
import { listServerSnapshots } from '../services/backup-restore.js';

/**
 * Managed database routes (task П6), mounted under `/api/projects` next to
 * `createDeploysRouter` — the resource belongs to a project, so its path does
 * (`/api/projects/:id/database`). A separate file rather than another 200
 * lines in `projects.ts` because the whole feature is one noun with four
 * verbs, and it is easier to audit when it is not interleaved with domains.
 *
 * Permissions (task П4): reading is `view`, creating and deleting are
 * `manage_projects`. Deleting additionally re-authenticates with the CALLING
 * user's password — the same rule the three destructive backup routes follow
 * (`server/src/routes/backups.ts`'s `reauth`, and note it is the caller's
 * password since П4, not the owner's).
 */

type Env = { Variables: { db: DbClient } };

/** What the delete says about a `DATABASE_URL` it did not remove. */
const DELETE_ENV_WARNINGS: Record<'foreign' | 'unreadable' | 'none', string | null> = {
  none: null,
  foreign:
    'Переменная DATABASE_URL оставлена без изменений — её значение больше не указывает на удалённую базу.',
  unreadable:
    'Переменную DATABASE_URL не удалось расшифровать, поэтому она оставлена без изменений — проверьте её в редакторе окружения (обычно так выглядит незавершённая ротация ENCRYPTION_KEY).',
};

/**
 * §3.17: что ротация говорит про `DATABASE_URL`.
 *
 * Успех — это НЕ «пароль сменён»: пока проект не передеплоен, работающий
 * процесс держит старую строку подключения и продолжает ей пользоваться
 * (соединение уже установлено). Молчание здесь читалось бы как «всё
 * применилось», и владелец узнал бы правду при первом же рестарте сайта.
 */
const ROTATE_WARNINGS: Record<'foreign' | 'unreadable' | 'none', string> = {
  none:
    'Пароль сменён. Переменная DATABASE_URL обновлена и применится со следующим деплоем — до него ' +
    'работающий процесс продолжит пользоваться уже открытым соединением.',
  foreign:
    'Пароль сменён, но переменная DATABASE_URL оставлена без изменений — её значение указывает не на эту базу. ' +
    'Новый пароль есть только в панели: если проект должен ходить в управляемую базу, поправьте переменную вручную.',
  unreadable:
    'Пароль сменён, но переменную DATABASE_URL не удалось расшифровать, поэтому она оставлена без изменений — ' +
    'проверьте её в редакторе окружения (обычно так выглядит незавершённая ротация ENCRYPTION_KEY).',
};

/**
 * §3.18: что панель говорит после восстановления.
 *
 * Успех здесь — тоже не «всё хорошо»: приложение держит открытые соединения к
 * базе, содержимое которой только что заменили, а `pg_restore` мог дойти до
 * конца, пропустив часть операторов. Оба факта обязаны быть в тексте, иначе
 * «Восстановлено» накроет наполовину восстановленную базу.
 */
const RESTORE_WARNING = (ignoredErrors: number): string =>
  ignoredErrors > 0
    ? `pg_restore пропустил ${ignoredErrors} операторов — часть данных могла не восстановиться. ` +
      'Проверьте базу и перезапустите сайт (Деплой или перезапуск сервиса).'
    : 'Перезапустите сайт (Деплой или перезапуск сервиса): открытые соединения приложения указывают на прежнее содержимое базы.';

const notFound = (message: string) => ({
  success: false as const,
  error: { code: 'NOT_FOUND', message },
});

/** Maps a service-level failure to its HTTP shape; anything else is a 500. */
function fail(err: unknown) {
  if (err instanceof DatabaseServiceError) {
    return {
      body: {
        success: false as const,
        error: {
          code: err.code,
          message: err.message,
          // §3.32: два отказа `--ensure` несут КОМАНДУ, которой владелец
          // обходит их сам (apt не может писать внутри mount-namespace юнита
          // панели). Едет в `details` — слот для этого уже объявлен конвертом
          // ошибки (`packages/shared/src/types/api.ts`), — чтобы карточка
          // нарисовала кнопку «скопировать», а не абзац в тосте.
          ...(err.command ? { details: { command: err.command } } : {}),
        },
      },
      status: err.status as 400 | 404 | 409 | 502,
    };
  }
  return null;
}

export function createDatabasesRouter() {
  const app = new Hono<Env>();

  // GET /:id/database — the row (never the password) plus, when the caller
  // asks, what the host says right now.
  app.get('/:id/database', requirePermission('view'), async (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    if (!getProject(db, projectId)) return c.json(notFound('Project not found'), 404);

    const database = getDatabase(db, projectId);
    if (!database) return c.json({ success: true, data: { database: null, health: null } });

    // Live check is opt-in (`?health=1`): it opens an SSH session, and the
    // project page must not pay for that on every render.
    let health = null;
    if (c.req.query('health') === '1') {
      try {
        health = await checkDatabaseHealth(db, projectId, makePrivateKeyResolver(db));
      } catch (err) {
        // A server that is down is not a reason to hide the row the panel
        // already knows about — it is the reason to show it as unreachable.
        console.warn(`[database] health check failed for ${projectId}:`, err);
        // `listenAddresses: null` — «не спрашивали», а не «localhost»: сервер,
        // который не ответил, ничего не доказал (§3.19).
        health = { ready: false, exists: false, listenAddresses: null };
      }
    }
    return c.json({ success: true, data: { database, health } });
  });

  // POST /:id/database — create role + database, inject DATABASE_URL.
  app.post('/:id/database', requirePermission('manage_projects'), async (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    const project = getProject(db, projectId);
    if (!project) return c.json(notFound('Project not found'), 404);

    try {
      const result = await createDatabase(db, projectId, makePrivateKeyResolver(db));
      const me = requireUser(c);
      recordAudit(db, {
        event: AUDIT_EVENTS.databaseCreated,
        userId: me.id,
        username: me.username,
        ip: getClientIp(c),
        // Identifiers and outcome only — the password and the URL that carries
        // it never go near the journal (audit-service.ts's contract).
        details: { projectId, engine: result.database.engine, dbName: result.database.dbName },
      });
      return c.json({ success: true, data: result }, 201);
    } catch (err) {
      const mapped = fail(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // DELETE /:id/database — drop everything, with re-auth.
  app.delete(
    '/:id/database',
    requirePermission('manage_projects'),
    zValidator('json', deleteDatabaseSchema),
    async (c) => {
      const db = c.get('db');
      const projectId = c.req.param('id');
      if (!getProject(db, projectId)) return c.json(notFound('Project not found'), 404);

      const existing = getDatabase(db, projectId);
      // 404 BEFORE the password check on purpose: this is not a login, there
      // is nothing to enumerate (the caller already holds a session and can
      // read the project), and asking for a password to delete nothing is a
      // worse experience for no security gain.
      if (!existing) return c.json(notFound('У проекта нет базы данных'), 404);

      const me = requireUser(c);
      const user = getUserById(db, me.id);
      const { password } = c.req.valid('json');
      if (!user || !(await verifyPassword(password, user.passwordHash))) {
        return c.json(
          { success: false, error: { code: 'UNAUTHORIZED', message: 'Неверный пароль' } },
          401,
        );
      }

      let envKept = false;
      let envKeptReason: EnvKeptReason = null;
      // QA F-21: непустая строка = агенту бэкапов не удалось сказать, что базы
      // больше нет, и он будет каждую ночь пытаться снять её дамп.
      let backupWarning: string | null = null;
      try {
        ({ envKept, envKeptReason, backupWarning } = await dropDatabase(
          db,
          projectId,
          makePrivateKeyResolver(db),
        ));
      } catch (err) {
        const mapped = fail(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }

      recordAudit(db, {
        event: AUDIT_EVENTS.databaseDeleted,
        userId: me.id,
        username: me.username,
        ip: getClientIp(c),
        details: {
          projectId,
          engine: existing.engine,
          dbName: existing.dbName,
          envKept,
          envKeptReason,
        },
      });
      return c.json({
        success: true,
        data: {
          deleted: true,
          envKept,
          envKeptReason,
          // Said out loud, because silence here reads as "the variable is
          // gone" (review M8). Two different reasons, two different sentences:
          // one is a decision the owner made (they repointed the variable),
          // the other is a state they need to know about (nobody can read it,
          // so the panel refused to guess and left it alone).
          // The backup half (QA F-21) rides the same field: the deletion has
          // already happened either way, so both are things to SAY, never
          // reasons to answer with an error.
          warning:
            [DELETE_ENV_WARNINGS[envKeptReason ?? 'none'], backupWarning]
              .filter(Boolean)
              .join(' ') || null,
        },
      });
    },
  );

  // POST /:id/database/password — rotate the role's password (§3.17).
  app.post(
    '/:id/database/password',
    requirePermission('manage_projects'),
    zValidator('json', rotateDatabasePasswordSchema),
    async (c) => {
      const db = c.get('db');
      const projectId = c.req.param('id');
      if (!getProject(db, projectId)) return c.json(notFound('Project not found'), 404);

      const existing = getDatabase(db, projectId);
      // 404 перед паролем — та же логика, что у DELETE: перечислять нечего,
      // сессия у вызывающего уже есть, а просить пароль ради ничего незачем.
      if (!existing) return c.json(notFound('У проекта нет базы данных'), 404);

      const me = requireUser(c);
      const user = getUserById(db, me.id);
      const { password } = c.req.valid('json');
      // Re-auth ПАРОЛЕМ ВЫЗЫВАЮЩЕГО, как у удаления базы и трёх бэкапных
      // роутов: ротация меняет креды под работающим сайтом, и до следующего
      // деплоя он продолжит ходить со старой строкой.
      if (!user || !(await verifyPassword(password, user.passwordHash))) {
        return c.json(
          { success: false, error: { code: 'UNAUTHORIZED', message: 'Неверный пароль' } },
          401,
        );
      }

      let envKept = false;
      let envKeptReason: EnvKeptReason = null;
      try {
        ({ envKept, envKeptReason } = await rotateDatabasePassword(
          db,
          projectId,
          makePrivateKeyResolver(db),
        ));
      } catch (err) {
        const mapped = fail(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }

      recordAudit(db, {
        event: AUDIT_EVENTS.databasePasswordRotated,
        userId: me.id,
        username: me.username,
        ip: getClientIp(c),
        // Ни старого пароля, ни нового: идентификаторы и исход.
        details: { projectId, engine: existing.engine, dbName: existing.dbName, envKept },
      });
      return c.json({
        success: true,
        data: {
          rotated: true,
          envKept,
          envKeptReason,
          warning: ROTATE_WARNINGS[envKeptReason ?? 'none'],
        },
      });
    },
  );

  // ─── Восстановление управляемой базы из снимка (§3.18) ────────────────────
  //
  // Три ручки вместо одной, и это не церемония:
  //
  //   * список снимков — чтобы диалог не требовал от владельца знать id;
  //   * dry-run — читающий, без пароля: он отвечает на вопрос «а есть ли вообще
  //     дамп этой базы в этом снимке». Узнать это ПОСЛЕ `--clean` значит
  //     получить пустую базу и нечем её наполнить;
  //   * сам restore — с re-auth, как удаление базы: `pg_restore --clean`
  //     уничтожает текущее содержимое.
  //
  // Всё скоупится ПРОЕКТОМ, а не сервером: карточка базы живёт на странице
  // проекта, и `manage_servers` (право страницы бэкапов) для восстановления
  // СВОЕЙ базы требовать незачем — здесь работает `manage_projects`, то же
  // право, что у создания и удаления.
  app.get('/:id/database/snapshots', requirePermission('view'), async (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    if (!getProject(db, projectId)) return c.json(notFound('Project not found'), 404);
    const database = getDatabase(db, projectId);
    if (!database) return c.json(notFound('У проекта нет базы данных'), 404);

    try {
      const snapshots = await listServerSnapshots({ db }, database.serverId);
      return c.json({ success: true, data: snapshots });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Snapshot listing failed';
      return c.json({ success: false, error: { code: 'SNAPSHOTS_ERROR', message } }, 500);
    }
  });

  app.post(
    '/:id/database/restore/dry-run',
    requirePermission('manage_projects'),
    zValidator('json', pgRestoreDryRunSchema),
    async (c) => {
      const db = c.get('db');
      const projectId = c.req.param('id');
      if (!getProject(db, projectId)) return c.json(notFound('Project not found'), 404);
      try {
        const plan = await planPgRestore(
          { db, resolvePrivateKey: makePrivateKeyResolver(db) },
          projectId,
          c.req.valid('json').snapshotId,
        );
        return c.json({ success: true, data: plan });
      } catch (err) {
        const mapped = fail(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        const message = err instanceof Error ? err.message : 'Dry-run failed';
        return c.json({ success: false, error: { code: 'DRY_RUN_ERROR', message } }, 500);
      }
    },
  );

  app.post(
    '/:id/database/restore',
    requirePermission('manage_projects'),
    zValidator('json', pgRestoreSchema),
    async (c) => {
      const db = c.get('db');
      const projectId = c.req.param('id');
      if (!getProject(db, projectId)) return c.json(notFound('Project not found'), 404);

      const existing = getDatabase(db, projectId);
      if (!existing) return c.json(notFound('У проекта нет базы данных'), 404);

      const me = requireUser(c);
      const user = getUserById(db, me.id);
      const { password, snapshotId } = c.req.valid('json');
      // Re-auth паролем ВЫЗЫВАЮЩЕГО: `pg_restore --clean` сносит текущее
      // содержимое базы — это то же по весу действие, что удаление.
      if (!user || !(await verifyPassword(password, user.passwordHash))) {
        return c.json(
          { success: false, error: { code: 'UNAUTHORIZED', message: 'Неверный пароль' } },
          401,
        );
      }

      try {
        const result = await runPgRestore(
          { db, resolvePrivateKey: makePrivateKeyResolver(db) },
          projectId,
          snapshotId,
        );
        recordAudit(db, {
          event: AUDIT_EVENTS.databaseRestored,
          userId: me.id,
          username: me.username,
          ip: getClientIp(c),
          // Идентификаторы и исход. Число проигнорированных ошибок здесь
          // потому, что «восстановлено с 7 пропущенными операторами» — это
          // отдельное состояние базы, и через месяц о нём спросят журнал.
          details: {
            projectId,
            dbName: result.dbName,
            snapshotId: result.snapshotId,
            bytes: result.bytes,
            ignoredErrors: result.ignoredErrors,
          },
        });
        return c.json({
          success: true,
          data: { ...result, warning: RESTORE_WARNING(result.ignoredErrors) },
        });
      } catch (err) {
        const mapped = fail(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    },
  );

  // GET /:id/database/dump — `pg_dump -Fc`, streamed through the panel.
  app.get('/:id/database/dump', requirePermission('manage_projects'), async (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    if (!getProject(db, projectId)) return c.json(notFound('Project not found'), 404);

    try {
      // §3.20: стрим, а не буфер. Ответ начинает течь только после того, как
      // сервис дождался ПЕРВЫХ БАЙТ или кода возврата, — поэтому отказ хелпера
      // (кривой слаг, базы нет, sudo не пустил) по-прежнему приезжает обычным
      // 502 с читаемым текстом, а не оборванным «успешным» файлом.
      const { filename, stream } = await openDatabaseDump(
        db,
        projectId,
        makePrivateKeyResolver(db),
      );
      const me = requireUser(c);
      recordAudit(db, {
        event: AUDIT_EVENTS.databaseDumpDownloaded,
        userId: me.id,
        username: me.username,
        ip: getClientIp(c),
        // Размера здесь больше нет, и это следствие, а не потеря: он был
        // доступен ровно потому, что весь архив лежал в памяти панели. Журнал
        // отвечает на вопрос «кто вынес копию клиентских данных из парка», а
        // ответ на него известен в момент выдачи доступа — оборванная на
        // середине выгрузка тоже вынесла часть.
        details: { projectId, streamed: true },
      });
      c.header('Content-Type', 'application/octet-stream');
      // The filename is derived from the validated slug, so it cannot carry a
      // quote or a newline into the header.
      c.header('Content-Disposition', `attachment; filename="${filename}"`);
      // Node Readable → web ReadableStream: Hono отдаёт его чанками, и
      // back-pressure работает по-настоящему — медленный клиент притормаживает
      // pg_dump, а не наполняет кучу панели.
      return c.body(Readable.toWeb(stream) as ReadableStream<Uint8Array>);
    } catch (err) {
      const mapped = fail(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  return app;
}
