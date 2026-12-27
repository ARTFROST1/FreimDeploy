import { Hono } from 'hono';
import { z } from 'zod/v3';
import { zValidator } from '../lib/validator.js';
import type { DbClient } from '@fd/db';
import type { SelfUpdateBlockedReason } from '@fd/shared';
import { getSystemMetrics, SERVICE_NAME_PATTERN } from '../services/system-service.js';
import { getServiceUnitLogs } from '../services/service-service.js';
import { makePrivateKeyResolver } from '../services/ssh-key-service.js';
import { requirePermission, requireUser } from '../middleware/permissions.js';
import { getClientIp } from '../middleware/ip-whitelist.js';
import { recordAudit, AUDIT_EVENTS } from '../services/audit-service.js';
import {
  getSelfUpdateStatus,
  checkLatestRelease,
  startSelfUpdate,
  readUnitJournal,
  SelfUpdateRefusal,
  type SelfUpdateDeps,
} from '../services/self-update-service.js';

type Env = { Variables: { db: DbClient } };

/** Русские тексты отказа — из спеки §5.1, серверная строка для `mutationErrorText`. */
function blockedMessage(reason: SelfUpdateBlockedReason): string {
  switch (reason) {
    case 'dev':
      return 'Сборка из исходников не обновляется';
    case 'no_update':
      return 'Установлена последняя версия';
    case 'unit_missing':
      return 'Юнит обновления ещё не установлен — обновите один раз вручную: sudo frostdeploy update';
    case 'running':
      return 'Обновление уже идёт';
    case 'queue_busy':
      return 'Идёт деплой или бэкап — дождитесь конца';
  }
}

export function createSystemRouter(selfUpdateDeps: SelfUpdateDeps = {}) {
  const app = new Hono<Env>();

  // GET / — system metrics
  app.get('/', requirePermission('view'), async (c) => {
    const metrics = await getSystemMetrics();
    return c.json({ success: true, data: metrics });
  });

  // Same pattern the service layer enforces (fd-<project>, plus the V1
  // frostdeploy-<project> form). Shared so the route validator can't drift out of
  // sync with SERVICE_NAME_PATTERN — an earlier drift here rejected every V2 `fd-*`
  // service at the route and surfaced as "failed to load logs" in the Logs tab.
  //
  // Форма — ПЕРВЫЙ из двух замков (§3.50). Она структурно недостижима для юнита
  // самой панели (`frostdeploy`, без `-<суффикса>`) и для шаблонного агента
  // бэкапов (`fd-backup@…`, `@` не в классе символов), чьи журналы несут попытки
  // входа, адреса и чужие секреты. ВТОРОЙ замок — БД: `getServiceUnitLogs`
  // читает журнал только того юнита, который панель знает строкой `services` или
  // `projects`, и только на ТОМ сервере, где эта строка живёт. Ослаблять нельзя
  // ни один из двух: без формы вернётся доступ к чужим юнитам хоста, без БД —
  // чтение журнала не того хоста, ради которого §3.50 и чинится.
  const logsParamSchema = z.object({
    serviceName: z.string().regex(SERVICE_NAME_PATTERN),
  });

  const logsQuerySchema = z.object({
    lines: z.coerce.number().int().min(1).max(10000).default(200),
    /**
     * Необязателен: имя юнита уникально в пределах СЕРВЕРА, а не платформы,
     * поэтому один и тот же `fd-<проект>` законно живёт на двух серверах.
     * Обычно строка находится однозначно и параметр не нужен; на коллизии
     * маршрут отвечает 409 и просит назвать проект, а не выбирает сам.
     */
    projectId: z.string().min(1).optional(),
  });

  // GET /logs/:serviceName — service logs, читанные НА ХОСТЕ ПРОЕКТА (§3.50).
  app.get(
    '/logs/:serviceName',
    requirePermission('view'),
    zValidator('param', logsParamSchema),
    zValidator('query', logsQuerySchema),
    async (c) => {
      const db = c.get('db');
      const { serviceName } = c.req.valid('param');
      const { lines, projectId } = c.req.valid('query');

      const result = await getServiceUnitLogs(db, serviceName, {
        lines,
        projectId,
        resolvePrivateKey: makePrivateKeyResolver(db),
      });

      if (result.kind === 'not_found') {
        return c.json(
          {
            success: false,
            error: {
              code: 'NOT_FOUND',
              message: `Панель не знает юнита ${serviceName} — журнал читать негде`,
            },
          },
          404,
        );
      }
      if (result.kind === 'ambiguous') {
        return c.json(
          {
            success: false,
            error: {
              code: 'AMBIGUOUS_SERVICE',
              message:
                `Юнит ${serviceName} есть на нескольких серверах ` +
                `(проекты: ${result.projectIds.join(', ')}) — укажите projectId`,
            },
          },
          409,
        );
      }
      return c.json({ success: true, data: { logs: result.logs } });
    },
  );

  // GET /update — карточка самообновления панели (спека §4.6).
  app.get('/update', requirePermission('view'), async (c) => {
    return c.json({ success: true, data: await getSelfUpdateStatus(c.get('db'), selfUpdateDeps) });
  });

  // POST /update/check — свежий опрос releases/latest, минуя кэш.
  app.post('/update/check', requirePermission('manage_settings'), async (c) => {
    const db = c.get('db');
    await checkLatestRelease(db, selfUpdateDeps);
    return c.json({ success: true, data: await getSelfUpdateStatus(db, selfUpdateDeps) });
  });

  // POST /update — попросить systemd обновить панель (§4.6).
  app.post('/update', requirePermission('manage_settings'), async (c) => {
    const db = c.get('db');
    const me = requireUser(c);
    const status = await getSelfUpdateStatus(db, selfUpdateDeps);
    if (status.blockedReason) {
      return c.json(
        {
          success: false,
          error: {
            code: 'UPDATE_BLOCKED',
            reason: status.blockedReason,
            message: blockedMessage(status.blockedReason),
          },
        },
        409,
      );
    }
    try {
      await startSelfUpdate(db, { trigger: 'manual', actor: me.username }, selfUpdateDeps);
    } catch (err) {
      if (err instanceof SelfUpdateRefusal) {
        // Единый текст на одну причину: `blockedMessage`, а не формулировка
        // сервиса — иначе один и тот же `reason` показывал бы разные слова
        // в зависимости от того, где именно отказ случился.
        return c.json(
          {
            success: false,
            error: {
              code: 'UPDATE_BLOCKED',
              reason: err.reason,
              message: blockedMessage(err.reason),
            },
          },
          409,
        );
      }
      throw err;
    }
    // Аудит пишется ПОСЛЕ успешного старта, не до: `startSelfUpdate` сам
    // перепроверяет статус и может отказать (гонка между этим предчеком и
    // вызовом — например, очередь заняла задание за это время), а строка
    // «обновление запущено» обязана появляться, только когда оно и правда
    // запущено. `--no-block` возвращает управление за миллисекунды, панель
    // ещё минуты живёт после него — записать успеваем.
    recordAudit(db, {
      event: AUDIT_EVENTS.panelUpdateStarted,
      userId: me.id,
      username: me.username,
      ip: getClientIp(c),
      details: { from: status.currentVersion, to: status.latest?.version },
    });
    // 202: старт запрошен, но результат ещё не известен — грейс-период Task 4
    // держит прогон `pending` в этом же ответе, ровно то, что ждёт UI.
    return c.json({ success: true, data: await getSelfUpdateStatus(db, selfUpdateDeps) }, 202);
  });

  // GET /update/log — журнал fd-selfupdate.service. Отдельная функция, НЕ
  // `getServiceUnitLogs` — замок §3.50 знает только юниты из БД, и ослаблять
  // его нельзя.
  app.get(
    '/update/log',
    requirePermission('manage_settings'),
    zValidator('query', z.object({ lines: z.coerce.number().int().min(1).max(2000).default(200) })),
    async (c) => {
      const { lines } = c.req.valid('query');
      return c.json({
        success: true,
        data: { lines: await readUnitJournal(selfUpdateDeps, lines) },
      });
    },
  );

  return app;
}

const app = createSystemRouter();
export default app;
