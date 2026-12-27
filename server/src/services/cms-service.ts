import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { projects, type DbClient } from '@fd/db';
import { pickPrimaryOf } from '@fd/shared';
import { listServices } from './service-service.js';
import { getLocalExecutor, type Executor } from '../lib/executor/index.js';
import { setEncryptedSetting, getDecryptedSetting } from './settings-service.js';
import { applyServerCaddyConfig, portalDomainSite, platformAddress } from './caddy-service.js';
import { makePrivateKeyResolver } from './ssh-key-service.js';
import { getLocalServer } from './project-service.js';

const SERVICE_NAME = 'fd-portal';
const PORTAL_PORT = 9100;
const SETTINGS_KEY = 'portal_admin_token';

/** Overridable for tests — same contract as systemd-unit.ts's FD_UNIT_DIR. */
function dataDir(): string {
  return process.env.FD_PORTAL_DATA_DIR || '/var/lib/frostdeploy-portal';
}

function unitDir(): string {
  return process.env.FD_UNIT_DIR || '/etc/systemd/system';
}

function envPath(): string {
  return `${dataDir()}/portal.env`;
}

function unitPath(): string {
  return `${unitDir()}/${SERVICE_NAME}.service`;
}

/**
 * Root-owned validating installer. Same path and same override rationale as
 * pipeline/systemd-unit.ts: overridable only so the e2e suites can substitute a
 * stub, and not a weakening because sudoers pins the absolute path — pointing
 * this elsewhere makes sudo refuse rather than run anything.
 */
function unitHelper(): string {
  return process.env.FD_UNIT_HELPER || '/usr/local/lib/frostdeploy/fd-install-unit';
}

function systemctlHelper(): string {
  return process.env.FD_SYSTEMCTL_HELPER || '/usr/local/lib/frostdeploy/fd-systemctl';
}

// KEEP IN SYNC with scripts/dist/fd-portal.service — a byte-copy. Diverging
// here would make `enableCms` install a unit that doesn't match what the
// installer ships, silently splitting panel-managed and installer-managed
// hosts onto different unit definitions. Exported (not just kept as a module
// constant) so cms-service.test.ts can assert byte-equality against the file
// on disk instead of relying on this comment alone.
export const UNIT_CONTENT = `[Unit]
Description=FrostDeploy Client Portal - CMS access for site owners' clients
After=network.target frostdeploy.service

[Service]
Type=simple
User=frostdeploy
WorkingDirectory=/opt/frostdeploy/current/portal
ExecStart=/usr/bin/node portal.js
Environment=HOME=/var/lib/frostdeploy-portal
# env у данных (НЕ в /opt): переживает update/rollback и пишется панелью без sudo
EnvironmentFile=/var/lib/frostdeploy-portal/portal.env
# Everything this service creates is group-readable at most, never
# world-readable: the SQLite DB (ssh_keys, env_variables, sessions) and its
# -wal/-shm sidecars are recreated by SQLite at runtime, so a 640 chmod applied
# by hand is lost on the next restart unless the process umask enforces it.
# 0027 = rwxr-x--- on dirs, rw-r----- on files (audit H-1).
UMask=0027

Restart=on-failure
RestartSec=5

# Logging
StandardOutput=journal
StandardError=journal
SyslogIdentifier=fd-portal

# Sandboxing
ProtectSystem=strict
ProtectHome=true
NoNewPrivileges=true
PrivateTmp=true
ReadWritePaths=/var/lib/frostdeploy-portal

# Resource limits
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
`;

export interface CmsStatus {
  /** unit-файл установлен */
  enabled: boolean;
  /** systemctl is-active */
  active: boolean;
  /** https://cms.<домен> или null (нет домена) */
  url: string | null;
  /** Caddy-реаплай упал (не блокирует включение/выключение) */
  caddyWarning?: string;
}

/** The stored admin token client-portal calls use to authenticate as the panel. */
export function getPortalAdminToken(db: DbClient): string | null {
  return getDecryptedSetting(db, SETTINGS_KEY);
}

/**
 * Ensures `portal.env` exists with everything the unit needs, WITHOUT ever
 * rotating an existing `PORTAL_ENCRYPTION_KEY` — the portal DB's ciphertexts
 * are encrypted with that key, so rewriting it on a re-enable would orphan
 * every row the portal has already written. If the file exists but predates
 * PORTAL_ADMIN_TOKEN (older installs), only that one line is appended.
 *
 * Returns the admin token so the caller can sync it into settings — always,
 * on every call, so a settings row that was cleared/lost gets restored from
 * whatever's on disk instead of silently staying out of sync.
 */
function ensurePortalEnv(db: DbClient): string {
  mkdirSync(dataDir(), { recursive: true });
  const path = envPath();
  let token: string;

  if (existsSync(path)) {
    const content = readFileSync(path, 'utf8');
    const existing = content.match(/^PORTAL_ADMIN_TOKEN=(\S+)/m)?.[1];
    if (existing) {
      token = existing;
    } else {
      token = randomBytes(32).toString('hex');
      const sep = content.endsWith('\n') ? '' : '\n';
      writeFileSync(path, `${content}${sep}PORTAL_ADMIN_TOKEN=${token}\n`, { mode: 0o600 });
    }
  } else {
    token = randomBytes(32).toString('hex');
    const content = [
      `PORT=${PORTAL_PORT}`,
      'NODE_ENV=production',
      `DATABASE_PATH=${dataDir()}/portal.db`,
      `PORTAL_SESSION_SECRET=${randomBytes(32).toString('hex')}`,
      `PORTAL_ENCRYPTION_KEY=${randomBytes(32).toString('hex')}`,
      `PORTAL_ADMIN_TOKEN=${token}`,
      '',
    ].join('\n');
    writeFileSync(path, content, { mode: 0o600 });
  }

  setEncryptedSetting(db, SETTINGS_KEY, token);
  return token;
}

/** Up to 10 tries, 500ms apart — long enough for `node portal.js` to bind. */
async function waitUntilHealthy(): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORTAL_PORT}/health`);
      if (res.ok) return;
    } catch {
      // Not listening yet — keep polling.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  // Leave the service running (not stopped/rolled back) so its journal has
  // something to diagnose — the whole point of a "soft" activation step.
  throw new Error('fd-portal did not become healthy after restart');
}

/**
 * Installs/refreshes the unit and (re)starts it. Mirrors installUnit +
 * enableUnit + restartUnit from pipeline/systemd-unit.ts, but the portal's
 * unit is fixed (no per-project templating), so it's inlined here rather than
 * reusing that module's per-project UnitSpec shape.
 */
async function installAndStart(executor: Executor): Promise<void> {
  // Goes through the validating helper, like every other unit.
  //
  // The previous form was `sudo tee <path> && sudo systemctl daemon-reload`, and
  // it was the single worst grant in the whitelist: sudoers could constrain the
  // FILE NAME with a glob, but the unit BODY arrived on stdin unchecked, so
  // `User=root` plus any ExecStart was a direct path to uid 0 (AUDIT C-3).
  //
  // fd-install-unit special-cases this one unit name so its legitimately
  // out-of-tree paths (/opt/frostdeploy/current/portal, /var/lib/frostdeploy-portal)
  // pass validation — see the comment there for why that grants nothing extra.
  await executor.exec('sudo', [unitHelper(), SERVICE_NAME], { stdin: UNIT_CONTENT });
  await executor.exec('sudo', [systemctlHelper(), 'enable', SERVICE_NAME]);
  await executor.exec('sudo', [systemctlHelper(), 'restart', SERVICE_NAME]);
  await waitUntilHealthy();
}

/**
 * Re-applies the local server's Caddy config so `cms.<platform_domain>` is
 * routed. Failure here must not block enable/disable — the portal unit is
 * already up (or down); a broken Caddy re-apply is surfaced as a warning the
 * same way applyPanelDomain does in routes/settings.ts.
 */
async function applyCmsCaddy(db: DbClient): Promise<string | undefined> {
  const local = getLocalServer(db);
  if (!local) return undefined;
  try {
    await applyServerCaddyConfig(db, local.id, makePrivateKeyResolver(db));
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Turns the client-CMS portal on: writes/refreshes `portal.env`, installs and
 * (re)starts the `fd-portal` unit, waits for it to answer `/health`, then
 * re-applies Caddy so `cms.<platform_domain>` routes to it. Idempotent — safe
 * to call again on an already-enabled portal (e.g. to pick up a new domain).
 */
export async function enableCms(
  db: DbClient,
  executor: Executor = getLocalExecutor(),
): Promise<CmsStatus> {
  ensurePortalEnv(db);
  await installAndStart(executor);
  const caddyWarning = await applyCmsCaddy(db);
  const status = await getCmsStatus(db, executor);
  return caddyWarning ? { ...status, caddyWarning } : status;
}

/**
 * The "soft" switch (spec §4.2): stops and disables the unit but leaves the
 * unit file AND `portal.env`/portal DB in place, so re-enabling later is just
 * a restart, not a full re-provision.
 */
export async function disableCms(
  db: DbClient,
  executor: Executor = getLocalExecutor(),
): Promise<CmsStatus> {
  await executor.exec('sudo', [systemctlHelper(), 'stop', SERVICE_NAME], { allowNonZero: true });
  await executor.exec('sudo', [systemctlHelper(), 'disable', SERVICE_NAME], { allowNonZero: true });
  return getCmsStatus(db, executor);
}

export async function getCmsStatus(
  db: DbClient,
  executor: Executor = getLocalExecutor(),
): Promise<CmsStatus> {
  const enabled = existsSync(unitPath());
  const result = await executor.exec('systemctl', ['is-active', SERVICE_NAME], {
    allowNonZero: true,
  });
  const active = result.stdout.trim() === 'active';
  const site = portalDomainSite(db);
  const url = site ? `https://${site.domain}` : null;
  return { enabled, active, url };
}

/**
 * Restarts the fd-portal unit on demand (CMS tab's "Restart" action) — e.g.
 * to pick up an env change or recover from a stuck process. Does not touch
 * the unit file or portal.env; a plain `systemctl restart`.
 */
export async function restartCms(executor: Executor = getLocalExecutor()): Promise<void> {
  await executor.exec('sudo', [systemctlHelper(), 'restart', SERVICE_NAME]);
}

/**
 * Calls the portal's admin API (127.0.0.1:9100) with the stored bearer token.
 * Throws `CMS_NOT_ENABLED` when no token is on record — enableCms has never
 * run, or the settings row was cleared — rather than firing an unauthenticated
 * request the portal would just 401 anyway.
 */
export async function portalAdminFetch(
  db: DbClient,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const token = getPortalAdminToken(db);
  if (!token) throw new Error('CMS_NOT_ENABLED');
  const headers = new Headers(init?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  try {
    return await fetch(`http://127.0.0.1:${PORTAL_PORT}${path}`, { ...init, headers });
  } catch {
    // A soft-disabled (unit stopped) or crashed portal surfaces as a bare
    // network TypeError from fetch; without this marker it escapes the routes'
    // catch blocks as a generic 500 («Внутренняя ошибка сервера») — live-hit
    // in the rc.10 e2e pass when granting access with the CMS switched off.
    throw new Error('CMS_UNAVAILABLE');
  }
}

/**
 * Maps the two portalAdminFetch failure markers to a user-facing error body;
 * null for anything else (let the route rethrow). Both are 409s: the caller's
 * fix is the same — go to the CMS tab and turn the portal on.
 */
export function cmsDownErrorBody(err: unknown): { code: string; message: string } | null {
  if (!(err instanceof Error)) return null;
  if (err.message === 'CMS_NOT_ENABLED') {
    return { code: 'CMS_NOT_ENABLED', message: 'Сначала включите CMS' };
  }
  if (err.message === 'CMS_UNAVAILABLE') {
    return {
      code: 'CMS_UNAVAILABLE',
      message: 'CMS выключена или недоступна — проверьте вкладку CMS',
    };
  }
  return null;
}

/**
 * Приводит `siteUrl` каждого клиента портала к текущему платформенному адресу
 * его проекта. Идемпотентно: клиента с уже верным адресом не трогает.
 *
 * ─── Зачем ──────────────────────────────────────────────────────────────────
 *
 * `siteUrl` — ЕДИНСТВЕННОЕ место на платформе, где платформенный адрес проекта
 * (`<имя>.<домен платформы>`) хранится копией, а не выводится: портал — отдельный
 * сервис со своей базой, вычислить его сам он не может, и панель отдаёт готовую
 * строку один раз, при выдаче доступа (`routes/projects.ts`, grant-access).
 * Смена домена платформы делала эту копию протухшей у ВСЕХ клиентов разом:
 * редактор грузил в iframe адрес, на котором больше нет маршрута, а
 * `frame-ancestors` сайта к тому времени уже указывал на новый портал.
 *
 * Починить это можно было только отзывом и повторной выдачей доступа — то есть
 * клиент получал новый пароль и новый API-ключ из-за переезда, к которому не
 * имел никакого отношения (у портала нет и не было записи, обновляющей адрес;
 * `PATCH /admin/clients/:id/site-url` появился ради этой функции).
 *
 * ─── Почему ничего не бросает ───────────────────────────────────────────────
 *
 * Вызывается из сохранения настроек, а выключенный или упавший портал не должен
 * мешать сменить домен: домен — источник правды, синхронизация догоняет. Поэтому
 * все три исхода возвращаются отчётом, а не исключением, и вызывающий решает,
 * что показать владельцу. Ровно та же логика, что у `applyPanelDomain` в
 * routes/settings.ts.
 */
export interface PortalSiteUrlSync {
  /** Сколько клиентов переселено на новый адрес. */
  updated: number;
  /** Клиенты, чей проект панель уже не знает (или у него нет платформенного адреса). */
  skipped: number;
  /** Кого переселить не удалось и почему. */
  failed: Array<{ id: string; reason: string }>;
  /** Портал недоступен целиком — синхронизировать было негде. */
  unavailable: string | null;
}

interface PortalClientRow {
  id: string;
  frostdeployProjectId: string;
  siteUrl: string;
  /** Появился вместе с `PATCH /admin/clients/:id/content-root` (§5.3); у
   *  портала прошлых релизов поля нет — отсюда `?`. */
  contentRoot?: string | null;
}

/**
 * Подкаталог сайта, который проект ДОЛЖЕН иметь в портале сейчас. Ровно та же
 * выборка, что делает выдача доступа (`server/src/routes/projects.ts`,
 * grant-access): primary среди web/static-сервисов, фолбэк на `project.rootDir`
 * для legacy-проектов без services-строк. Держать две разные выборки нельзя —
 * синхронизация тогда «чинила» бы клиента на путь, которого выдача доступа
 * никогда бы ему не дала.
 *
 * `undefined` — проекта в панели уже нет: тогда правильного значения не
 * существует и трогать клиента нельзя (в отчёте это `skipped`).
 */
export function resolveProjectContentRoot(
  db: DbClient,
  projectId: string,
): string | null | undefined {
  const project = db
    .select({ rootDir: projects.rootDir })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  if (!project) return undefined;
  const routable = listServices(db, projectId).filter(
    (s) => s.runtime === 'static' || s.role === 'web',
  );
  return pickPrimaryOf(routable)?.rootDir ?? project.rootDir ?? null;
}

/**
 * Приводит `content_root` каждого клиента портала к rootDir web-сервиса его
 * проекта. Идемпотентно: клиента с уже верным подкаталогом не трогает.
 *
 * ─── Зачем ──────────────────────────────────────────────────────────────────
 *
 * `content_root` панель отдаёт порталу ОДИН раз, при выдаче доступа, и до §5.3
 * он там застывал навсегда. Стоило сменить rootDir web-сервиса (переезд сайта
 * в монорепе, добавление второго сервиса, который стал primary) — и клиент
 * ломался МОЛЧА: все пути GitHub уходят через `withContentRoot`, поэтому
 * первый же экран редактора получал 404 на схеме, а владелец узнавал об этом
 * от клиента. Единственной починкой был отзыв и повторная выдача доступа —
 * новый пароль и новый API-ключ из-за переезда каталога.
 *
 * Отчёт и молчаливость — как у `syncPortalSiteUrls` выше: выключенный портал
 * не повод отменять то, ради чего синхронизацию позвали.
 */
export interface PortalContentRootSync {
  /** Скольким клиентам подкаталог поправили. */
  updated: number;
  /** Клиенты, чей проект панель уже не знает. */
  skipped: number;
  /** Кого починить не удалось и почему. */
  failed: Array<{ id: string; reason: string }>;
  /** Портал недоступен целиком. */
  unavailable: string | null;
}

export async function syncPortalContentRoots(db: DbClient): Promise<PortalContentRootSync> {
  const result: PortalContentRootSync = { updated: 0, skipped: 0, failed: [], unavailable: null };

  let list: PortalClientRow[];
  try {
    const res = await portalAdminFetch(db, '/admin/clients');
    if (!res.ok) {
      result.unavailable = `PORTAL_HTTP_${res.status}`;
      return result;
    }
    const body = (await res.json().catch(() => null)) as { data?: PortalClientRow[] } | null;
    if (!body || !Array.isArray(body.data)) {
      result.unavailable = 'PORTAL_BAD_RESPONSE';
      return result;
    }
    list = body.data;
  } catch (err) {
    result.unavailable = err instanceof Error ? err.message : String(err);
    return result;
  }

  for (const client of list) {
    const wanted = resolveProjectContentRoot(db, client.frostdeployProjectId);
    if (wanted === undefined) {
      result.skipped++;
      continue;
    }
    if ((client.contentRoot ?? null) === wanted) continue;

    try {
      const res = await portalAdminFetch(
        db,
        `/admin/clients/${encodeURIComponent(client.id)}/content-root`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contentRoot: wanted }),
        },
      );
      if (res.ok) result.updated++;
      else result.failed.push({ id: client.id, reason: `HTTP ${res.status}` });
    } catch (err) {
      result.failed.push({
        id: client.id,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}

export async function syncPortalSiteUrls(db: DbClient): Promise<PortalSiteUrlSync> {
  const result: PortalSiteUrlSync = { updated: 0, skipped: 0, failed: [], unavailable: null };

  let list: PortalClientRow[];
  try {
    const res = await portalAdminFetch(db, '/admin/clients');
    if (!res.ok) {
      result.unavailable = `PORTAL_HTTP_${res.status}`;
      return result;
    }
    const body = (await res.json().catch(() => null)) as { data?: PortalClientRow[] } | null;
    if (!body || !Array.isArray(body.data)) {
      result.unavailable = 'PORTAL_BAD_RESPONSE';
      return result;
    }
    list = body.data;
  } catch (err) {
    // CMS_NOT_ENABLED / CMS_UNAVAILABLE из portalAdminFetch — оба означают
    // «портала сейчас нет», и оба не повод отменять смену домена.
    result.unavailable = err instanceof Error ? err.message : String(err);
    return result;
  }

  for (const client of list) {
    const project = db
      // serverId — потому что платформенный адрес выводится из домена ЕГО
      // сервера (PLT-F22): у проекта на втором сервере он свой.
      .select({ name: projects.name, serverId: projects.serverId })
      .from(projects)
      .where(eq(projects.id, client.frostdeployProjectId))
      .get();
    const address = project ? platformAddress(db, project.name, project.serverId) : null;
    if (!address) {
      result.skipped++;
      continue;
    }

    const wanted = `https://${address}`;
    if (client.siteUrl === wanted) continue;

    try {
      const res = await portalAdminFetch(
        db,
        `/admin/clients/${encodeURIComponent(client.id)}/site-url`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ siteUrl: wanted }),
        },
      );
      if (res.ok) result.updated++;
      else result.failed.push({ id: client.id, reason: `HTTP ${res.status}` });
    } catch (err) {
      result.failed.push({
        id: client.id,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}
