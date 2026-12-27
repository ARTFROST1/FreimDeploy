import { Hono } from 'hono';
import { zValidator } from '../lib/validator.js';
import { eq, and, ne, count, sql } from 'drizzle-orm';
import { servers, projects, sshKeys } from '@fd/db';
import type { DbClient } from '@fd/db';
import { confirmSshHostKeySchema, createServerSchema, updateServerSchema } from '@fd/shared';
import {
  generateSshKey,
  deleteSshKey,
  makePrivateKeyResolver,
} from '../services/ssh-key-service.js';
import { getExecutor } from '../lib/executor/index.js';
import { scanServer } from '../services/server-scanner.js';
import { checkServerHealth } from '../services/server-health.js';
import {
  applyServerCaddyConfig,
  collectServerSites,
  serverPlatformDomain,
} from '../services/caddy-service.js';
import { serverPlatformDomainConflicts } from '../services/address-registry.js';
import { getSetting } from '../services/settings-service.js';
import { verifyDns } from '../services/proxy-service.js';
import { stripPortalHash } from '../services/project-service.js';
import { requirePermission, requireUser } from '../middleware/permissions.js';
import { scanSshHostKeys, sshHostKeyFingerprint } from '../services/ssh-host-key-service.js';
import { AUDIT_EVENTS, recordAudit } from '../services/audit-service.js';

type Env = { Variables: { db: DbClient } };

const app = new Hono<Env>();

// GET / — list servers with project counts
app.get('/', requirePermission('view'), (c) => {
  const db = c.get('db');
  const rows = db.select().from(servers).all();
  const counts = db
    .select({ serverId: projects.serverId, n: count() })
    .from(projects)
    .groupBy(projects.serverId)
    .all();
  const countMap = new Map(counts.map((r) => [r.serverId, r.n]));

  return c.json({
    success: true,
    data: rows.map((s) => ({ ...s, projectCount: countMap.get(s.id) ?? 0 })),
  });
});

// POST / — register a server: generates its dedicated ed25519 keypair and
// returns the bootstrap command to run on the new machine
app.post(
  '/',
  requirePermission('manage_servers'),
  zValidator('json', createServerSchema),
  async (c) => {
    const db = c.get('db');
    const data = c.req.valid('json');

    if (data.portRangeEnd <= data.portRangeStart) {
      return c.json(
        {
          success: false,
          error: {
            code: 'BAD_REQUEST',
            message: 'portRangeEnd must be greater than portRangeStart',
          },
        },
        400,
      );
    }

    const key = await generateSshKey(db, data.name);
    const created = db
      .insert(servers)
      .values({
        name: data.name,
        host: data.host,
        sshPort: data.sshPort,
        sshUser: data.sshUser,
        sshKeyId: key.id,
        portRangeStart: data.portRangeStart,
        portRangeEnd: data.portRangeEnd,
        status: 'provisioning',
      })
      .returning()
      .get();

    // ─── Однострочник подключения (BKP-F27, живой прогон 2026-09-02) ────────
    //
    // Здесь стояла ссылка на несуществующий репозиторий `artfrost` (полный
    // адрес дословно не приводится: он под запретом регресс-теста).
    // Такого репозитория нет — 404, и он им никогда не был: приватный
    // репозиторий исходников тоже 404, а `bootstrap-server.sh` в
    // дистрибутивный не публиковался вовсе. То есть ЕДИНСТВЕННЫЙ путь
    // подключения клиентского сервера не работал ни разу, а панель при этом
    // рапортовала успех: сервер заводился в базе, ключ генерировался, и
    // только команда, которую владелец шёл выполнять, никуда не вела.
    //
    // Теперь — `install.sh --server` из dist-репозитория: тот же файл, что
    // ставит панель, он же качает ПОДПИСАННЫЙ тарбол, проверяет подпись
    // вшитым ключом и запускает `bootstrap-server.sh` из распакованного
    // дерева. Так рядом с ним оказываются и валидирующие хелперы, и
    // вендоренные restic/sqlite3 — последние с raw.githubusercontent не
    // приходят в принципе, это бинари из тарбола.
    //
    // KEEP IN SYNC: имя dist-репозитория продублировано в
    // `scripts/dist/install.sh` (DIST_REPO) и в релизном workflow; общего
    // места у bash и TypeScript нет. Держит регрессом
    // `scripts/__tests__/server-onboarding-contract.test.ts`.
    const bootstrapCmd =
      `curl -fsSL https://raw.githubusercontent.com/ARTFROST1/FreimDeploy/main/install.sh ` +
      `| sudo bash -s -- --server --user ${data.sshUser} --pubkey '${key.publicKey}'`;

    return c.json(
      {
        success: true,
        data: {
          ...created,
          publicKey: key.publicKey,
          bootstrapCmd,
          // Surfaced so the UI can tell the operator what the one-liner actually
          // does before they paste it as root. bootstrap-server.sh delegates the
          // whole security baseline to harden-host.sh, so every server onboarded
          // through the panel gets it — that is the fix for the audit's structural
          // finding, where hardening existed but only ever ran on managed targets.
          hardening: {
            applied: [
              'SSH: только по ключу, root без пароля, MaxAuthTries 3 (нейтрализуется и cloud-init drop-in)',
              'fail2ban: jail sshd + jail по логам Caddy на 401/403/429',
              'UFW: политика по умолчанию DENY incoming, открыты только 22/80/443',
              'unattended-upgrades: автоматические security-обновления',
              'journald: постоянное хранение с лимитом 500M',
              'sudo: только валидирующие хелперы fd-install-unit / fd-create-user, без tee и useradd',
              'Права: 750 на каталоги данных, 640 на *.db, 600 на .env, UMask=0027 в юнитах',
              'Docker (если установлен): UFW становится авторитетным через DOCKER-USER',
            ],
            warning:
              'Скрипт отключит вход по паролю SSH. Перед запуском убедитесь, что вход по ключу работает, и держите под рукой VNC-консоль хостера. Скрипт ставит авто-откат на 5 минут и печатает, как его отменить.',
            // Тот же однострочник с `--dry-run`: bootstrap печатает отчёт и
            // НЕ трогает хост. Раньше здесь стояло `sudo bash
            // bootstrap-server.sh --dry-run` — совет, невыполнимый по той же
            // причине, что и сама команда: файла у владельца нет.
            verifyCmd:
              `curl -fsSL https://raw.githubusercontent.com/ARTFROST1/FreimDeploy/main/install.sh ` +
              `| sudo bash -s -- --server --dry-run --user ${data.sshUser} --pubkey '${key.publicKey}'`,
          },
        },
      },
      201,
    );
  },
);

// GET /:id — server details
app.get('/:id', requirePermission('view'), (c) => {
  const db = c.get('db');
  const server = db
    .select()
    .from(servers)
    .where(eq(servers.id, c.req.param('id')))
    .get();
  if (!server) {
    return c.json(
      { success: false, error: { code: 'NOT_FOUND', message: 'Server not found' } },
      404,
    );
  }
  const serverProjects = db
    .select()
    .from(projects)
    .where(eq(projects.serverId, server.id))
    .all()
    .map(stripPortalHash);
  const key = server.sshKeyId
    ? db.select().from(sshKeys).where(eq(sshKeys.id, server.sshKeyId)).get()
    : null;
  return c.json({
    success: true,
    data: { ...server, projects: serverProjects, publicKey: key?.publicKey ?? null },
  });
});

// Discovery is deliberately non-authoritative: ssh-keyscan observes the key
// over the same untrusted network. The UI requires an out-of-band comparison
// before the separate owner-only confirmation call persists anything.
app.post('/:id/host-key/scan', requirePermission('manage_servers'), async (c) => {
  const db = c.get('db');
  const server = db
    .select()
    .from(servers)
    .where(eq(servers.id, c.req.param('id')))
    .get();
  if (!server) {
    return c.json(
      { success: false, error: { code: 'NOT_FOUND', message: 'Server not found' } },
      404,
    );
  }
  if (server.isLocal) {
    return c.json(
      { success: false, error: { code: 'BAD_REQUEST', message: 'Local server does not use SSH' } },
      400,
    );
  }
  try {
    const candidates = await scanSshHostKeys(server.host, server.sshPort);
    return c.json({
      success: true,
      data: { candidates, currentFingerprint: server.sshHostFingerprint },
    });
  } catch (err) {
    return c.json(
      {
        success: false,
        error: {
          code: 'SSH_HOST_KEY_SCAN_FAILED',
          message: err instanceof Error ? err.message : String(err),
        },
      },
      502,
    );
  }
});

app.post(
  '/:id/host-key/confirm',
  requirePermission('manage_servers'),
  zValidator('json', confirmSshHostKeySchema),
  async (c) => {
    const db = c.get('db');
    const actor = requireUser(c);
    if (actor.role !== 'owner') {
      return c.json(
        {
          success: false,
          error: {
            code: 'FORBIDDEN',
            message: 'Подтвердить или заменить SSH host key может только владелец панели',
          },
        },
        403,
      );
    }
    const server = db
      .select()
      .from(servers)
      .where(eq(servers.id, c.req.param('id')))
      .get();
    if (!server) {
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Server not found' } },
        404,
      );
    }
    if (server.isLocal) {
      return c.json(
        {
          success: false,
          error: { code: 'BAD_REQUEST', message: 'Local server does not use SSH' },
        },
        400,
      );
    }
    const wanted = c.req.valid('json');
    if (sshHostKeyFingerprint(wanted.publicKey) !== wanted.fingerprint) {
      return c.json(
        {
          success: false,
          error: {
            code: 'HOST_KEY_MISMATCH',
            message: 'Fingerprint does not match the submitted public key',
          },
        },
        400,
      );
    }
    try {
      const live = await scanSshHostKeys(server.host, server.sshPort);
      if (!live.some((candidate) => candidate.publicKey === wanted.publicKey)) {
        return c.json(
          {
            success: false,
            error: {
              code: 'HOST_KEY_CHANGED',
              message: 'SSH host key changed since it was inspected. Scan and verify it again.',
            },
          },
          409,
        );
      }
    } catch (err) {
      return c.json(
        {
          success: false,
          error: {
            code: 'SSH_HOST_KEY_SCAN_FAILED',
            message: err instanceof Error ? err.message : String(err),
          },
        },
        502,
      );
    }
    const verifiedAt = new Date().toISOString();
    const updated = db
      .update(servers)
      .set({
        sshHostPublicKey: wanted.publicKey,
        sshHostFingerprint: wanted.fingerprint,
        sshHostKeyVerifiedAt: verifiedAt,
        updatedAt: verifiedAt,
      })
      .where(eq(servers.id, server.id))
      .returning()
      .get();
    recordAudit(db, {
      event: server.sshHostFingerprint
        ? AUDIT_EVENTS.serverSshHostKeyRotated
        : AUDIT_EVENTS.serverSshHostKeyPinned,
      userId: actor.id,
      username: actor.username,
      details: {
        serverId: server.id,
        serverName: server.name,
        previousFingerprint: server.sshHostFingerprint,
        fingerprint: wanted.fingerprint,
      },
    });
    return c.json({ success: true, data: updated });
  },
);

// POST /:id/check — SSH health-check; on success marks online + stores public IP
//
// Тело проверки живёт в `services/server-health.ts` (ROADMAP §3.49): тот же
// набор фактов и та же запись статуса нужны фоновому пингу парка
// (`server-health-scheduler.ts`), а два независимых определения «сервер online»
// разошлись бы — кнопка говорила бы одно, тайл «Серверы» другое.
app.post('/:id/check', requirePermission('manage_servers'), async (c) => {
  const db = c.get('db');
  const server = db
    .select()
    .from(servers)
    .where(eq(servers.id, c.req.param('id')))
    .get();
  if (!server) {
    return c.json(
      { success: false, error: { code: 'NOT_FOUND', message: 'Server not found' } },
      404,
    );
  }

  // Форма ответа не меняется: `previousStatus`/`status` — служебные поля для
  // планировщика, клиенту они не нужны.
  const { previousStatus: _prev, status: _next, ...result } = await checkServerHealth(db, server);
  return c.json({ success: true, data: result });
});

// POST /:id/scan — read-only pre-flight scan; recommends owner/guest profile.
// Never writes to the target (see server-scanner.ts). Safe on foreign servers.
app.post('/:id/scan', requirePermission('manage_servers'), async (c) => {
  const db = c.get('db');
  const server = db
    .select()
    .from(servers)
    .where(eq(servers.id, c.req.param('id')))
    .get();
  if (!server) {
    return c.json(
      { success: false, error: { code: 'NOT_FOUND', message: 'Server not found' } },
      404,
    );
  }
  try {
    const executor = await getExecutor(server, makePrivateKeyResolver(db));
    const scan = await scanServer(executor);
    // Store the facts and recommendation, but NEVER change the profile here —
    // the recommendation is advisory. Auto-flipping silently broke an owner
    // server that the panel itself manages (its own Caddy read as "foreign").
    // The user chooses the profile in the UI, where owner is disabled only
    // when the scan actually blocks it.
    db.update(servers)
      .set({
        lastScan: JSON.stringify(scan),
        detectedPanel: scan.controlPanel.kind === 'none' ? null : scan.controlPanel.kind,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(servers.id, server.id))
      .run();
    return c.json({ success: true, data: scan });
  } catch (err) {
    return c.json({
      success: true,
      data: { reachable: false, error: err instanceof Error ? err.message : String(err) },
    });
  }
});

/**
 * POST /:id/caddy-apply — перекатить конфиг Caddy на этом сервере (ROADMAP §8.0).
 *
 * Конфиг — чистая функция базы и применяется целиком (инвариант 1 карты
 * caddy-domains.md), но применить его отдельным действием было НЕЧЕМ: здесь
 * жили только `check` и `scan`. Сервер, которому apply не доехал — SSH моргнул
 * во время смены домена платформы, привязки домена, удаления проекта, — можно
 * было догнать единственным способом: пересохранить домен ещё раз или
 * задеплоить на нём любой проект. То есть чинить одно, меняя другое, — при том
 * что отчёт `domainMove` прямо называет сервер, которому не доехало
 * (`ui/src/lib/domain-move.ts`), и не даёт по нему ничего нажать.
 *
 * Идемпотентно по построению: то же самое, что делает деплой, привязка домена и
 * смена домена платформы. Guest-сервер отвечает честным отказом, а не тихим
 * «применено»: его веб-сервер ставили не мы, и `applyServerCaddyConfig` вышел
 * бы рано (инвариант 8).
 */
app.post('/:id/caddy-apply', requirePermission('manage_servers'), async (c) => {
  const db = c.get('db');
  const server = db
    .select()
    .from(servers)
    .where(eq(servers.id, c.req.param('id')))
    .get();
  if (!server) {
    return c.json(
      { success: false, error: { code: 'NOT_FOUND', message: 'Server not found' } },
      404,
    );
  }

  // Guest выведен из эксплуатации 2026-08-13; ветка — для существующих строк.
  if (server.profile === 'guest') {
    return c.json({
      success: true,
      data: {
        applied: false,
        reason: 'guest',
        message:
          'Это guest-сервер: его веб-сервер ставили не мы, и заменять его конфиг панель не будет.',
      },
    });
  }

  try {
    await applyServerCaddyConfig(db, server.id, makePrivateKeyResolver(db));
  } catch (err) {
    // Причина обязана доехать целиком: Caddy отвергает конфиг ЦЕЛИКОМ из-за
    // одного нечитаемого лог-файла и продолжает работать на предыдущем
    // (инвариант 5), и текст отказа — единственное, по чему это видно.
    return c.json(
      {
        success: false,
        error: {
          code: 'CADDY_ERROR',
          message: `Конфиг не применился: ${err instanceof Error ? err.message : String(err)}`,
        },
      },
      500,
    );
  }

  return c.json({
    success: true,
    data: { applied: true, sites: collectServerSites(db, server.id).length },
  });
});

// PUT /:id — update server
app.put(
  '/:id',
  requirePermission('manage_servers'),
  zValidator('json', updateServerSchema),
  async (c) => {
    const db = c.get('db');
    const data = c.req.valid('json');
    // Guest mode retired (owner decision 2026-08-13): switching a server INTO
    // guest is closed. A server that is ALREADY guest may keep its profile —
    // an idempotent PUT from the existing UI must not start failing.
    if (data.profile === 'guest') {
      const current = db
        .select()
        .from(servers)
        .where(eq(servers.id, c.req.param('id')))
        .get();
      if (current && current.profile !== 'guest') {
        return c.json(
          {
            success: false,
            error: {
              code: 'BAD_REQUEST',
              message:
                'Guest-режим выведен из эксплуатации (2026-08-13) — новые guest-серверы больше не создаются.',
            },
          },
          400,
        );
      }
    }
    /**
     * Домен платформы сервера (PLT-F22) — не просто ещё одно поле.
     *
     * Он переселяет платформенные адреса ВСЕХ проектов этого сервера разом,
     * поэтому здесь то же самое, что делает смена общей настройки: сначала
     * скан конфликтов в новой зоне, потом запись, потом ПЕРЕРЕНДЕР конфига
     * Caddy. Без последнего шага новый адрес существовал бы только в панели, а
     * веб-сервер продолжал бы отвечать на старом до следующего деплоя.
     *
     * Пустая строка означает «своего домена нет» и пишется как NULL: так
     * `serverPlatformDomain` однозначно падает на общую настройку, а не
     * сравнивает пустые строки.
     */
    const serverId = c.req.param('id');
    const currentEndpoint = db.select().from(servers).where(eq(servers.id, serverId)).get();
    const domainChanging = data.platformDomain !== undefined;
    if (domainChanging && data.platformDomain) {
      /**
       * Один и тот же домен на ДВУХ серверах — не «общая зона», а разбитая
       * маршрутизация, и отказать надо здесь, до записи.
       *
       * Соблазн понятный: добавить второй wildcard-записи ещё один A на новый
       * IP и держать весь парк под одним доменом. Но DNS так не работает.
       * `*.example.com → IP1, IP2` — это round-robin: КАЖДОЕ имя зоны
       * резолвится в ОБА адреса, и клиент выбирает любой. Сайт при этом живёт
       * на одном сервере, а второй про такой хост не знает — примерно половина
       * запросов упирается в него и получает ошибку TLS. Ровно это мы видели
       * живьём 2026-09-03, когда адрес проекта с 157 указывал на 148.
       *
       * Имена от столкновения защищены и без этой проверки: `createProject`
       * спрашивает реестр и откажет второму `shop` в той же зоне. Но отказ
       * придёт ПОЗЖЕ и в другом месте — человек, назначивший общий домен,
       * получит непонятное «имя занято» на пустом сервере. Честнее сказать
       * сразу и назвать рабочий способ.
       */
      const current = db
        .select({ name: servers.name })
        .from(servers)
        .where(eq(servers.id, serverId))
        .get();
      const wanted = data.platformDomain.trim().toLowerCase();
      const twin = db
        .select({ id: servers.id, name: servers.name })
        .from(servers)
        .where(and(ne(servers.id, serverId), eq(sql`lower(${servers.platformDomain})`, wanted)))
        .get();
      if (twin) {
        const suggestion = `${current?.name ?? 'srv'}.${wanted}`;
        return c.json(
          {
            success: false,
            error: {
              code: 'CONFLICT',
              message:
                `Домен «${data.platformDomain}» уже закреплён за сервером «${twin.name}». ` +
                'Один домен на два сервера не даёт общей зоны: две A-записи на один wildcard — ' +
                'это round-robin, каждое имя резолвится в ОБА адреса, и примерно половина ' +
                'запросов приходит на сервер, который про этот сайт не знает. Дайте этому ' +
                `серверу свой поддомен того же домена — например «${suggestion}», с ` +
                'wildcard-записью на его IP.',
            },
          },
          409,
        );
      }
    }

    /**
     * Вторая половина: даже в СВОЕЙ зоне новый домен может оказаться занят —
     * чужим доменом, привязанным руками, или адресом панели/портала. Смена
     * переселяет адреса всех проектов этого сервера разом, поэтому скан идёт
     * ДО записи, как и у смены общей настройки.
     *
     * Скан стоит на `domainChanging`, а НЕ под непустым значением (PLT-F29).
     * Очистка зоны — тоже переезд, и самый разрушительный: проекты уходят в
     * общую зону, wildcard которой обычно ведёт на другую машину. Живьём
     * 2026-09-07 это выглядело так: у stand-157 зона стала NULL, Caddy на нём
     * перерисовался с `*.sfotk-ai.ru`, а эта запись указывает на 148 — шесть
     * сайтов разом перестали отвечать, и панель показала успех. Пустую цель
     * `serverPlatformDomainConflicts` сама разворачивает в общую настройку.
     */
    if (domainChanging) {
      const target = data.platformDomain || null;
      const conflicts = serverPlatformDomainConflicts(db, serverId, target);
      if (conflicts.length > 0) {
        const zone = target ?? getSetting(db, 'platform_domain') ?? 'общей';
        return c.json(
          {
            success: false,
            error: {
              code: 'CONFLICT',
              message:
                `В зоне «${zone}» уже заняты адреса, которые получат проекты ` +
                `этого сервера: ${conflicts.map((x) => x.address).join(', ')}. ` +
                (conflicts[0]?.owner.reason ?? ''),
            },
          },
          409,
        );
      }
    }

    const updated = db
      .update(servers)
      .set({
        ...data,
        ...(domainChanging ? { platformDomain: data.platformDomain || null } : {}),
        ...((data.host !== undefined && data.host !== currentEndpoint?.host) ||
        (data.sshPort !== undefined && data.sshPort !== currentEndpoint?.sshPort)
          ? {
              sshHostPublicKey: null,
              sshHostFingerprint: null,
              sshHostKeyVerifiedAt: null,
            }
          : {}),
        updatedAt: new Date().toISOString(),
      })
      .where(eq(servers.id, serverId))
      .returning()
      .get();
    if (!updated) {
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Server not found' } },
        404,
      );
    }
    if (
      currentEndpoint?.sshHostFingerprint &&
      ((data.host !== undefined && data.host !== currentEndpoint.host) ||
        (data.sshPort !== undefined && data.sshPort !== currentEndpoint.sshPort))
    ) {
      const actor = requireUser(c);
      recordAudit(db, {
        event: AUDIT_EVENTS.serverSshHostKeyInvalidated,
        userId: actor.id,
        username: actor.username,
        details: {
          serverId,
          serverName: updated.name,
          previousFingerprint: currentEndpoint.sshHostFingerprint,
        },
      });
    }

    // Best-effort, как и в остальных местах: строка УЖЕ изменена, и валить
    // запрос из-за недоступного в эту секунду Caddy значило бы сообщить
    // обратное тому, что произошло. Владелец увидит старые адреса до
    // следующего применения конфига — это чинится кнопкой «Перекатить Caddy».
    if (domainChanging && updated.profile === 'owner') {
      try {
        await applyServerCaddyConfig(db, serverId, makePrivateKeyResolver(db));
      } catch (err) {
        console.warn(`[servers] Caddy config not re-applied after domain change:`, err);
      }
    }
    return c.json({ success: true, data: updated });
  },
);

/**
 * GET /:id/domain-check — резолвится ли зона сервера НА ЭТОТ сервер.
 *
 * Подсказать, какую запись завести, недостаточно, и это выяснилось замером:
 * wildcard в DNS матчит НЕ ОДНУ метку, а несколько. На живом домене
 * `glubzhe.eshe.sfotk-ai.ru` резолвится через `*.sfotk-ai.ru` — то есть если
 * серверу назначили зону `s157.sfotk-ai.ru`, а запись `*.s157.sfotk-ai.ru`
 * завести забыли, имя `shop.s157.sfotk-ai.ru` всё равно ОТВЕТИТ — адресом
 * панели. Сайт при этом живёт на другом сервере, и владелец видит не «DNS не
 * настроен», а рабочее имя, отдающее чужой ответ.
 *
 * Поэтому проверка спрашивает не «резолвится ли», а «резолвится ли ИМЕННО
 * СЮДА», и умеет назвать виновника: если ответил другой IP — это отвечает
 * родительский wildcard, и запись отсутствует.
 *
 * Имя-проба намеренно не существует как проект: отвечает на него ровно
 * wildcard зоны, а не чей-то конкретный адрес.
 */
app.get('/:id/domain-check', requirePermission('view'), async (c) => {
  const db = c.get('db');
  const server = db
    .select()
    .from(servers)
    .where(eq(servers.id, c.req.param('id')))
    .get();
  if (!server) {
    return c.json(
      { success: false, error: { code: 'NOT_FOUND', message: 'Server not found' } },
      404,
    );
  }

  const zone = serverPlatformDomain(db, server.id);
  const expectedIp = server.publicIp ?? '';
  if (!zone || !expectedIp) {
    return c.json({
      success: true,
      data: {
        zone: zone || null,
        expectedIp: expectedIp || null,
        actualIp: null,
        ok: false,
        reason: !zone ? 'no-zone' : 'no-ip',
      },
    });
  }

  const probe = `fd-dns-probe.${zone}`;
  const result = await verifyDns(probe, expectedIp).catch(() => ({
    verified: false,
    actualIp: undefined,
  }));
  const actualIp = result.actualIp ?? null;
  return c.json({
    success: true,
    data: {
      zone,
      probe,
      expectedIp,
      actualIp,
      ok: result.verified,
      // 'wrong-ip' — самый интересный случай: имя отвечает, но не отсюда.
      // Значит записи `*.<зона>` нет и отвечает wildcard уровнем выше.
      reason: result.verified ? 'ok' : actualIp ? 'wrong-ip' : 'no-record',
    },
  });
});

// DELETE /:id — decommission (refuses while projects remain)
app.delete('/:id', requirePermission('manage_servers'), (c) => {
  const db = c.get('db');
  const server = db
    .select()
    .from(servers)
    .where(eq(servers.id, c.req.param('id')))
    .get();
  if (!server) {
    return c.json(
      { success: false, error: { code: 'NOT_FOUND', message: 'Server not found' } },
      404,
    );
  }

  const projectCount = db
    .select({ n: count() })
    .from(projects)
    .where(eq(projects.serverId, server.id))
    .get();
  if (projectCount && projectCount.n > 0) {
    return c.json(
      {
        success: false,
        error: {
          code: 'CONFLICT',
          message: `Server hosts ${projectCount.n} project(s). Migrate or delete them first (runbook 03).`,
        },
      },
      409,
    );
  }

  db.delete(servers).where(eq(servers.id, server.id)).run();
  if (server.sshKeyId) deleteSshKey(db, server.sshKeyId);
  return c.json({ success: true, data: { deleted: true } });
});

export default app;
