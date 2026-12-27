import { rm } from 'node:fs/promises';
import { eq, desc, sql, and, isNull } from 'drizzle-orm';
import { projects, deployments, envVariables, domains, servers, services, databases } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { CreateProjectInput, UpdateProjectInput, UpdateEnvVarsInput } from '@fd/shared';
import { DATABASE_URL_KEY, FRAMEWORKS } from '@fd/shared';
import {
  encrypt,
  decrypt,
  generateApiKey,
  generateSecret,
  hashApiKey,
  verifyApiKey,
} from '../lib/crypto.js';
import { getExecutor, type PrivateKeyResolver } from '../lib/executor/index.js';
import { removeUnit } from '../pipeline/systemd-unit.js';
import { listServices, toServiceDto } from './service-service.js';
import { deriveUnixUser, perSiteUserEligible, removeProjectUser } from '../pipeline/unix-user.js';
import { releaseBuildOwnership } from '../pipeline/build-user.js';
import { guestWorkspace } from '../pipeline/guest-pipeline.js';
import { shellQuote } from '../lib/executor/index.js';
import { applyServerCaddyConfig } from './caddy-service.js';

const encryptionKey = () => {
  const key = process.env.ENCRYPTION_KEY;
  if (!key) throw new Error('ENCRYPTION_KEY environment variable is not set');
  return key;
};

export function getLocalServer(db: DbClient) {
  return db.select().from(servers).where(eq(servers.isLocal, true)).get() ?? null;
}

/**
 * Every function that returns a project row to an HTTP response MUST strip
 * `portalApiKeyHash` (SHA-256 of the client-portal API key) and
 * `webhookSecret` (ciphertext of the git-push webhook secret, task П1) —
 * both are secrets. Replaced with `hasPortalAccess`/`hasWebhookSecret` so
 * callers can still tell whether either was issued without ever seeing the
 * hash/ciphertext itself.
 */
export function stripPortalHash<
  T extends { portalApiKeyHash: string | null; webhookSecret: string | null },
>(
  row: T,
): Omit<T, 'portalApiKeyHash' | 'webhookSecret'> & {
  hasPortalAccess: boolean;
  hasWebhookSecret: boolean;
} {
  const { portalApiKeyHash, webhookSecret, ...safeProject } = row;
  return {
    ...safeProject,
    hasPortalAccess: Boolean(portalApiKeyHash),
    hasWebhookSecret: Boolean(webhookSecret),
  };
}

export function listProjects(db: DbClient) {
  const latestDeploy = db
    .select({
      projectId: deployments.projectId,
      maxCreatedAt: sql<string>`MAX(${deployments.createdAt})`.as('max_created_at'),
    })
    .from(deployments)
    .groupBy(deployments.projectId)
    .as('latest_deploy');

  const rows = db
    .select({
      project: projects,
      serverName: servers.name,
      deployStatus: deployments.status,
      deployCommitSha: deployments.commitSha,
      deployCreatedAt: deployments.createdAt,
    })
    .from(projects)
    .leftJoin(servers, eq(projects.serverId, servers.id))
    .leftJoin(latestDeploy, eq(projects.id, latestDeploy.projectId))
    .leftJoin(
      deployments,
      and(
        eq(deployments.projectId, latestDeploy.projectId),
        eq(deployments.createdAt, latestDeploy.maxCreatedAt),
      ),
    )
    .orderBy(desc(projects.createdAt))
    .all();

  return rows.map((r) => ({
    ...stripPortalHash(r.project),
    serverName: r.serverName,
    lastDeploy: r.deployStatus
      ? {
          status: r.deployStatus,
          commitSha: r.deployCommitSha,
          createdAt: r.deployCreatedAt,
        }
      : null,
  }));
}

export function getProject(db: DbClient, id: string) {
  const project = db.select().from(projects).where(eq(projects.id, id)).get();
  if (!project) return null;

  const projectDomains = db.select().from(domains).where(eq(domains.projectId, id)).all();
  const server = db.select().from(servers).where(eq(servers.id, project.serverId)).get();

  return {
    ...stripPortalHash(project),
    domains: projectDomains,
    // D-P3-1: services are the main source for the UI's per-service views —
    // fetched here rather than making every caller of GET /:id do a second
    // round trip to GET /:id/services.
    services: listServices(db, id).map(toServiceDto),
    server: server
      ? { id: server.id, name: server.name, host: server.host, profile: server.profile }
      : null,
  };
}

/**
 * Issues (or rotates) the client-portal API key. `key` is normally omitted —
 * a fresh one is generated and persisted immediately, the existing behavior
 * every other caller relies on.
 *
 * grant-access is the one caller that passes `key` explicitly: it must send
 * the plaintext key to the portal BEFORE the hash is stored, because the
 * portal call can fail (409 duplicate email, CMS_NOT_ENABLED, network error,
 * 502). Rotating the stored hash first and only then calling the portal would
 * invalidate an existing client's key on every one of those failure paths —
 * a redeploy through the previously-issued key would start silently 401ing
 * even though grant-access itself never succeeded. So the route generates
 * the key, calls the portal, and only persists it here once the portal has
 * ack'd 201 — this function just needs to accept that exact value instead of
 * generating its own.
 */
export function setPortalApiKey(db: DbClient, projectId: string, key?: string): string | null {
  const exists = db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  if (!exists) return null;

  const finalKey = key ?? generateApiKey();
  db.update(projects)
    .set({ portalApiKeyHash: hashApiKey(finalKey), updatedAt: sql`(datetime('now'))` })
    .where(eq(projects.id, projectId))
    .run();
  return finalKey;
}

export function revokePortalApiKey(db: DbClient, projectId: string): boolean {
  const result = db
    .update(projects)
    .set({ portalApiKeyHash: null, updatedAt: sql`(datetime('now'))` })
    .where(eq(projects.id, projectId))
    .run();
  return result.changes > 0;
}

export function verifyPortalApiKeyForProject(
  db: DbClient,
  projectId: string,
  key: string,
): boolean {
  const project = db
    .select({ portalApiKeyHash: projects.portalApiKeyHash })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  if (!project?.portalApiKeyHash) return false;
  return verifyApiKey(key, project.portalApiKeyHash);
}

/**
 * Issues (or rotates) the git-push webhook secret (task П1). 32 random bytes
 * hex-encoded, stored ENCRYPTED (crypto.ts, same envelope as env vars/SSH
 * keys — unlike the portal key above, the webhook route must recover the
 * plaintext to verify an inbound HMAC, so a one-way hash won't do). Returned
 * in plaintext exactly once — the caller (route) never persists it anywhere
 * but this encrypted column.
 */
export function setWebhookSecret(db: DbClient, projectId: string): string | null {
  const exists = db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  if (!exists) return null;

  const secret = generateSecret(32);
  db.update(projects)
    .set({ webhookSecret: encrypt(secret, encryptionKey()), updatedAt: sql`(datetime('now'))` })
    .where(eq(projects.id, projectId))
    .run();
  return secret;
}

export function revokeWebhookSecret(db: DbClient, projectId: string): boolean {
  const result = db
    .update(projects)
    .set({ webhookSecret: null, updatedAt: sql`(datetime('now'))` })
    .where(eq(projects.id, projectId))
    .run();
  return result.changes > 0;
}

/** Previous key, present only while an ENCRYPTION_KEY rotation is in progress
 * — same pattern as ssh-key-service.ts's fallbackKeys(): a half-finished
 * rotation must not strand every configured webhook. */
const fallbackKeys = (): string[] =>
  process.env.ENCRYPTION_KEY_OLD ? [process.env.ENCRYPTION_KEY_OLD] : [];

/**
 * Decrypts a project's webhook-secret ciphertext (review fix, task П1) — the
 * one place that ever recovers the plaintext, and the common path both the
 * webhook route and any future caller (P3's GitHub App webhook) must go
 * through instead of reaching for `process.env.ENCRYPTION_KEY` directly.
 * Tries `ENCRYPTION_KEY` then `ENCRYPTION_KEY_OLD`, exactly like
 * `makePrivateKeyResolver` does for SSH keys — a rotation in progress must
 * not silently break every auto-deploy. Never throws: any failure (wrong
 * key, corrupt ciphertext) logs ONE line server-side (no secret material,
 * no project id — just that a decrypt failed) and returns null, so the
 * caller can answer the same uniform rejection it would for a wrong
 * signature.
 */
export function decryptWebhookSecret(ciphertext: string): string | null {
  try {
    return decrypt(ciphertext, encryptionKey(), fallbackKeys());
  } catch (err) {
    console.error(
      `[project-service] failed to decrypt a webhook secret: ${
        err instanceof Error ? err.message : 'unknown error'
      }`,
    );
    return null;
  }
}

/**
 * Raw project row for the webhook route (server/src/routes/webhooks.ts) —
 * deliberately NOT `stripPortalHash`-ed: the route needs the actual
 * `webhookSecret` ciphertext to decrypt and verify the inbound signature
 * against, plus `autoDeploy`/`autoDeployBranch`/`serverId`/`branch`. Never
 * return this row from an HTTP response as-is.
 */
export function getProjectForWebhook(db: DbClient, id: string) {
  return db.select().from(projects).where(eq(projects.id, id)).get() ?? null;
}

/**
 * Every auto-deploy-enabled project, for the shared GitHub App webhook (task
 * П3, `POST /api/webhooks/github-app`) to match against a push payload's
 * repository. Unlike `getProjectForWebhook` this isn't keyed by a single
 * project id: one App webhook delivery can fan out to several projects that
 * share a repo, so the repo/branch match (case-insensitive,
 * scheme-normalizing — `github-app-service.ts`'s `canonicalGithubRepo`) has
 * to happen in JS after this broad `autoDeploy=1` filter, not in SQL.
 */
export function getAutoDeployProjects(db: DbClient) {
  return db.select().from(projects).where(eq(projects.autoDeploy, true)).all();
}

/**
 * Тонкий срез ВСЕХ проектов — только для диагностической строки вебхука,
 * когда фанаут не нашёл ни одной цели (`server/src/routes/webhooks.ts`).
 *
 * Зачем отдельная функция, а не `getAutoDeployProjects` и не `listProjects`.
 * `getAutoDeployProjects` по построению не видит того, что как раз и нужно
 * объяснить: «проект на этот репозиторий ЕСТЬ, просто автодеплой у него
 * выключен» — самый частый и самый непрозрачный исход (живой инцидент
 * 03.09.2026: пуши доходили, подпись сходилась, деплой не ставился, и понять
 * почему было нечем). `listProjects` знает это, но тащит join с деплоями и
 * серверами ради полей, которые здесь не нужны.
 *
 * Вызывается ТОЛЬКО на промахе, не на каждой доставке.
 */
export function getProjectsForWebhookDiagnostics(db: DbClient) {
  return db
    .select({
      id: projects.id,
      repoUrl: projects.repoUrl,
      branch: projects.branch,
      autoDeploy: projects.autoDeploy,
      autoDeployBranch: projects.autoDeployBranch,
    })
    .from(projects)
    .all();
}

/**
 * V2 creation: pure DB registration. No port (allocated lazily at deploy for
 * kind=node), no directories, no unit — the pipeline provisions everything
 * idempotently on the TARGET server during the first deploy.
 */
export function createProject(db: DbClient, data: CreateProjectInput) {
  const server = data.serverId
    ? db.select().from(servers).where(eq(servers.id, data.serverId)).get()
    : getLocalServer(db);
  if (!server) {
    throw new Error(data.serverId ? 'Server not found' : 'No local server registered');
  }

  const framework = data.framework ?? null;
  const frameworkDefaults = framework ? FRAMEWORKS[framework] : null;
  // `kind` keeps its legacy meaning (static = files, node = "has a process")
  // and stays the source of truth for Caddy/static-branch logic until Phase 2.
  // A python project stores kind='node' here — it has a process, just not a
  // Node one. When the caller pins `runtime` explicitly, `kind` is DERIVED
  // from it (not the other way around) so the two can never disagree — e.g.
  // runtime:'python' always yields kind:'node', never a stray kind:'static'
  // with a process runtime underneath it.
  const kind = data.runtime
    ? data.runtime === 'static'
      ? 'static'
      : 'node'
    : (data.kind ??
      (frameworkDefaults ? (frameworkDefaults.startCmd === null ? 'static' : 'node') : 'node'));

  // appRuntime is the language/process runtime (static|node|python). Derive
  // it from kind/framework the same way `kind` itself is derived when the
  // caller doesn't pin one explicitly — so a plain `kind:'static'` project
  // still gets an explicit appRuntime instead of staying null forever.
  const appRuntime = data.runtime ?? (kind === 'static' ? 'static' : 'node');
  const role = data.role ?? 'web';

  // Per-site unix user for isolation: any project with a PROCESS runtime
  // (node or python — not static) on an OWNER server (static is served by
  // Caddy; guests never run our units). Python workers get per-site users too,
  // same as node — see doc/V2-PLAN.md §13.4.
  //
  // `server.isLocal` НЕ участвует (QA F-22): «панель на этом же хосте» — это
  // дефолтная установка продукта, а не машина разработчика, и именно на ней
  // сайт от `frostdeploy` читает ключ шифрования панели. Кто такая dev-машина —
  // решает `perSiteUserEligible`, одной функцией с деплой-пайплайном.
  const unixUser = perSiteUserEligible({
    hasProcessRuntime: appRuntime !== 'static',
    serverProfile: server.profile,
  })
    ? deriveUnixUser(data.name)
    : null;

  const created = db
    .insert(projects)
    .values({
      name: data.name,
      serverId: server.id,
      clientId: data.clientId ?? null,
      repoUrl: data.repoUrl,
      branch: data.branch ?? 'main',
      // Custom domains only. The platform address is derived from the project
      // name (see platformAddress) so it can never drift or be edited away.
      domain: data.domain ?? null,
      kind,
      appRuntime,
      role,
      framework,
      buildCmd: data.buildCmd ?? frameworkDefaults?.buildCmd ?? null,
      startCmd: data.startCmd ?? frameworkDefaults?.startCmd ?? null,
      outputDir: data.outputDir ?? frameworkDefaults?.outputDir ?? 'dist',
      rootDir: data.rootDir ?? null,
      extraPath: data.extraPath ?? null,
      runUser: data.runUser ?? null,
      unixUser,
      limitNofile: data.limitNofile ?? null,
      memMax: data.memMax ?? null,
      cpuQuota: data.cpuQuota ?? null,
      deployTarget: data.deployTarget ?? null,
      baseDir: `${process.env.FD_BASE_DIR || '/srv/frostdeploy'}/${data.name}`,
      serviceName: `fd-${data.name}`,
    })
    .returning()
    .get();

  // Every project holds N services (multiservice model, Phase 2 Task 10); a
  // freshly created project gets its own row immediately — UI and
  // env-scoping need it to exist from creation, not only after a first
  // deploy. Mapping mirrors the Task 2 backfill exactly (same field-for-field
  // copy from the just-inserted project row) so a legacy-shaped project and a
  // brand-new one land in the identical `services` shape. `serviceName` is
  // `fd-<project>` (D-P2-3: the project's own service never gets a `-<name>`
  // suffix), so on first deploy `resolveServices` finds this row as
  // `dbServices[0]` and marks it `action: 'keep'` — the pipeline never inserts
  // a second row for it. Имя строки — `primaryServiceName`, если вызывающий его
  // знает (мастер читает его из `services[]` файла), иначе прежнее `'app'`;
  // см. дефект A2 в `packages/shared/src/validators/project.ts`.
  db.insert(services)
    .values({
      projectId: created!.id,
      serverId: server.id,
      // Дефект A2: имя из `frostdeploy.json` (мастер знает его из `/detect-services`)
      // — иначе деплой заведёт ВТОРУЮ строку под объявленным именем, а эту
      // унесёт в teardown, и первый же неудачный деплой оставит дубль навсегда.
      name: data.primaryServiceName ?? 'app',
      runtime: appRuntime,
      role,
      rootDir: created!.rootDir,
      buildCmd: created!.buildCmd,
      install: 'auto',
      outputDir: created!.outputDir,
      startCmd: created!.startCmd,
      healthcheckPath: '/',
      port: created!.port,
      serviceName: created!.serviceName,
      domain: created!.domain,
      memMax: created!.memMax,
      cpuQuota: created!.cpuQuota,
      limitNofile: created!.limitNofile,
      extraPath: created!.extraPath,
      status: created!.status,
    })
    .run();

  if (data.envVars?.length) {
    const key = encryptionKey();
    db.insert(envVariables)
      .values(
        data.envVars.map((v) => ({
          projectId: created!.id,
          key: v.key,
          encryptedValue: encrypt(v.value, key),
          isSecret: v.isSecret ?? true,
          buildExposed: v.buildExposed ?? false,
        })),
      )
      .run();
  }

  return stripPortalHash(created!);
}

export function updateProject(db: DbClient, id: string, data: UpdateProjectInput) {
  const existing = db.select().from(projects).where(eq(projects.id, id)).get();
  if (!existing) return null;

  // `data.runtime` ('static'|'node'|'python') is the validator's field name,
  // matching frostdeploy.json — but it must NOT be spread straight onto the
  // DB row: `projects.runtime` is a different, pre-existing column meaning
  // the execution mechanism ('systemd'|'docker'). It's renamed to the
  // `appRuntime` column here (see packages/db/src/schema/projects.ts).
  const { domain: _domain, runtime, ...updateData } = data;

  const updated = db
    .update(projects)
    .set({
      ...updateData,
      ...(runtime !== undefined ? { appRuntime: runtime } : {}),
      updatedAt: sql`(datetime('now'))`,
    })
    .where(eq(projects.id, id))
    .returning()
    .get();

  return stripPortalHash(updated!);
}

/**
 * Deletes the project row AND cleans the target server: stops/removes the
 * unit, removes the project directory (v1 leaked both), and re-applies the
 * server's Caddy config so the addresses it answered on stop answering.
 */
/**
 * Deleting a project is refused while it still owns a managed database
 * (task П6, финальное ревью F1).
 *
 * The FK from `databases.project_id` is `on delete cascade`, so the ROW would
 * vanish silently — but `fdb_<slug>` and its role stay on the server forever:
 * outside the panel, outside the nightly backup (the agent's `PG_DATABASES`
 * comes from those very rows), and invisible in the UI. Worse, the helper's
 * `--create` is idempotent by design, so a later project with the SAME name
 * would ADOPT that database and start serving somebody else's data as its own.
 *
 * A cascade that also drops the database was the alternative and is worse: a
 * project delete would then destroy data no deploy can rebuild, behind a
 * confirmation dialog that never mentioned a database, and without the
 * password re-auth `DELETE /:id/database` deliberately requires. Refusing is
 * fail-safe, it keeps the destructive path where the re-auth is, and it costs
 * the owner one extra click.
 */
export class ProjectHasDatabaseError extends Error {
  readonly code = 'DATABASE_EXISTS';
  constructor(readonly dbName: string) {
    super(
      `У проекта есть база данных ${dbName} — сначала удалите её (карточка «База данных» на странице проекта), потом удаляйте проект`,
    );
    this.name = 'ProjectHasDatabaseError';
  }
}

export async function deleteProject(
  db: DbClient,
  id: string,
  resolvePrivateKey: PrivateKeyResolver,
): Promise<boolean> {
  const project = db.select().from(projects).where(eq(projects.id, id)).get();
  if (!project) return false;

  // BEFORE anything destructive — before the units are removed, before the
  // tree is rm -rf'd, before the row goes. This is the whole point of the
  // check: it must be impossible to reach the half-deleted state where the
  // database is orphaned but the project is already gone.
  const managed = db.select().from(databases).where(eq(databases.projectId, id)).get();
  if (managed) throw new ProjectHasDatabaseError(managed.dbName);

  const server = db.select().from(servers).where(eq(servers.id, project.serverId)).get();
  if (server) {
    try {
      // Guest mode retired 2026-08-13 — branch kept for existing rows; do not extend.
      if (server.profile === 'guest') {
        // Guest mode is strictly hands-off on the foreign server: we never
        // provisioned a unit/dir there and we must NOT rm the hoster's docroot.
        // The only thing we own is the control-plane build workspace, which
        // also holds decrypted build secrets (AUDIT T2.6).
        await rm(guestWorkspace(project.id), { recursive: true, force: true });
      } else {
        // Belt-and-braces: never rm -rf a path that isn't a sane project dir
        if (!/^[\w./-]+$/.test(project.baseDir) || project.baseDir.includes('..')) {
          throw new Error(`Refusing to delete suspicious baseDir: ${project.baseDir}`);
        }
        const executor = await getExecutor(server, resolvePrivateKey);
        // Multiservice teardown (Phase 2 Task 10): every service the project
        // holds gets its own unit removed — not just the legacy single
        // project.serviceName. `services` rows cascade-delete with the project
        // row below; this loop only has to clean up the SERVER side (systemd
        // units), which the DB delete can't reach.
        const projectServices = db
          .select()
          .from(services)
          .where(eq(services.projectId, project.id))
          .all();
        for (const svc of projectServices) {
          if (svc.runtime !== 'static') {
            await removeUnit(executor, svc.serviceName);
          }
        }
        // Вернуть дерево панели ДО rm -rf.
        //
        // Часть каталога проекта принадлежит не панели, а сборщику: кэши
        // пакетных менеджеров лежат в shared/.cache (см. buildCacheEnv) и
        // создаются под fd-<project> во время сборки — возврат владения
        // (--build-reclaim) касается только каталога релиза и на shared/ не
        // распространяется, потому что сайту нужно туда писать в рантайме.
        //
        // Панель в группе проекта не состоит, а `rm -rf` требует записи в
        // КАЖДЫЙ удаляемый подкаталог. Поэтому удаление проекта молча
        // (allowNonZero) оставляло на диске shared/.cache — иногда сотни
        // мегабайт, — а пересозданный одноимённый проект получал чужой каталог
        // с висячим uid удалённой учётки.
        //
        // Тот же root-хелпер, что возвращает каталог релиза: владельца он берёт
        // у родителя (/srv/frostdeploy — панель), а не из аргумента. До
        // removeProjectUser, потому что chown требует существующей группы.
        // Best-effort: сломанный или старый хелпер не должен блокировать
        // удаление проекта.
        const buildUser = project.unixUser ?? deriveUnixUser(project.name);
        try {
          await releaseBuildOwnership(executor, buildUser, project.baseDir);
        } catch (err) {
          console.warn(`[project] Could not reclaim ${project.baseDir} before delete:`, err);
        }
        // Снимаем `buildUser`, а НЕ `project.unixUser` (PLT-F19).
        //
        // Колонка `unix_user` отвечает только за РАНТАЙМ: `perSiteUserEligible`
        // требует процессного сервиса, поэтому у статического сайта она всегда
        // NULL. Но учётка у него всё равно есть — её заводит ИЗОЛЯЦИЯ СБОРКИ
        // (`build-user.ts`), которой хватает любого шага install/build, а он у
        // статики обычно есть (Astro, Vite). Через `if (project.unixUser)`
        // такой аккаунт не снимался никогда: живой прогон 2026-09-03 оставил на
        // 157 юзера и группу `fd-plt6-astro` после удаления проекта из панели.
        //
        // Хуже, что второго шанса нет: `uninstall --purge` ищет учётки по
        // юнитам и каталогам сайтов, а у удалённого проекта нет ни того, ни
        // другого — сирота переживала и полный снос хоста.
        //
        // Имя берём то же самое, что строкой выше уже отдано
        // `releaseBuildOwnership`: обе половины делят ОДИН аккаунт
        // (docs/build-isolation.md §1), поэтому для процессного проекта
        // `buildUser === project.unixUser` и поведение не меняется. Проект без
        // сборки вовсе (голый HTML) учётки не имел — хелпер на этот случай
        // отвечает «already absent», вызов best-effort.
        await removeProjectUser(executor, buildUser);
        await executor.execShell(`rm -rf ${shellQuote(project.baseDir)}`, { allowNonZero: true });
      }
    } catch (err) {
      console.warn(`[project] Server cleanup failed for ${project.name}:`, err);
    }
  }

  const result = db.delete(projects).where(eq(projects.id, id)).run();

  // AFTER the row is gone, so the re-rendered config no longer contains it.
  // Without this the deleted project kept every route it had: its platform
  // address and its custom domains went on answering — pointing at a directory
  // that had just been removed — until an unrelated action happened to apply
  // the config again. Best-effort: the row IS deleted, and failing the request
  // over a proxy that is momentarily down would report the opposite.
  if (result.changes > 0) {
    try {
      await applyServerCaddyConfig(db, project.serverId, resolvePrivateKey);
    } catch (err) {
      console.warn(`[project] Caddy config not re-applied after deleting ${project.name}:`, err);
    }
  }

  return result.changes > 0;
}

/**
 * Resolves the effective env-var row set for a project scope (spec D7).
 *
 * - `serviceId` null/undefined → ONLY the shared rows (`service_id IS NULL`)
 *   — exactly today's behavior for callers that don't pass a service.
 * - `serviceId` given → shared rows ∪ that service's own rows; on a key
 *   collision the service-own row wins (it shadows the shared default).
 */
function resolveEnvRows(db: DbClient, projectId: string, serviceId?: string | null) {
  const shared = db
    .select()
    .from(envVariables)
    .where(and(eq(envVariables.projectId, projectId), isNull(envVariables.serviceId)))
    .all();

  if (!serviceId) return shared;

  const own = db
    .select()
    .from(envVariables)
    .where(and(eq(envVariables.projectId, projectId), eq(envVariables.serviceId, serviceId)))
    .all();

  const merged = new Map(shared.map((r) => [r.key, r]));
  for (const r of own) merged.set(r.key, r); // own wins on key conflict
  return [...merged.values()];
}

export function getDecryptedEnvVars(
  db: DbClient,
  projectId: string,
  serviceId?: string | null,
): Array<{ key: string; value: string; buildExposed: boolean }> {
  const rows = resolveEnvRows(db, projectId, serviceId);
  return rows.map((r) => ({
    key: r.key,
    value: decrypt(r.encryptedValue, encryptionKey()),
    buildExposed: r.buildExposed,
  }));
}

/**
 * Decrypt one env var on demand for the panel's "reveal" eye icon —
 * `getProjectEnvVars` masks secrets on read (invariant: secrets at rest are
 * never echoed in bulk), so a saved secret's real value never reaches the
 * client except through this explicit, one-key-at-a-time lookup. Scope is
 * exact (project + this scopeId only), matching `setProjectEnvVars` — never
 * the shared∪own merge `resolveEnvRows` does, since the editor always knows
 * which single scope (shared or one service's own) a given row belongs to.
 */
export function getDecryptedEnvVar(
  db: DbClient,
  projectId: string,
  serviceId: string | null | undefined,
  key: string,
): string | null {
  const scopeId = serviceId || null;
  const row = db
    .select()
    .from(envVariables)
    .where(
      and(
        eq(envVariables.projectId, projectId),
        scopeId === null ? isNull(envVariables.serviceId) : eq(envVariables.serviceId, scopeId),
        eq(envVariables.key, key),
      ),
    )
    .get();
  if (!row) return null;
  // Fallback key included, same as `decryptWebhookSecret` and
  // `makePrivateKeyResolver` (re-review of М8): during an ENCRYPTION_KEY
  // rotation half the rows are still sealed under the previous key, and a
  // reveal that throws for those minutes is a panel that stops being able to
  // read its own secrets exactly while the operator is working on them.
  return decrypt(row.encryptedValue, encryptionKey(), fallbackKeys());
}

/**
 * Происхождение строки окружения (§9.7): написала её платформа или владелец.
 *
 * Колонки «кто записал» у `env_variables` нет и заводить её только ради этого
 * не стоит — вопрос имеет ответ ровно для тех ключей, у которых в БД есть
 * ВТОРОЙ, независимый след. Сегодня такой ключ один: `DATABASE_URL` проекта, у
 * которого есть управляемая база (`databases`) — её создание и пишет эту
 * строку (`createDatabase` → `upsertProjectEnvVar`). Всё остальное — владелец:
 * платформенный слой (`FD_*`, `PORT`) в таблицу не попадает вовсе, он живёт
 * только в env-файле сервиса.
 *
 * Зачем это наружу: до §9.7 законная платформенная строка была неотличима от
 * набранной руками, и предупреждение о «платформенных ключах» приходилось
 * вешать на импорт `.env` — то есть оно срабатывало и там, где всё правильно.
 */
function envOrigin(db: DbClient, projectId: string): (key: string) => 'platform' | 'owner' {
  let managed: boolean | null = null;
  return (key) => {
    if (key !== DATABASE_URL_KEY) return 'owner';
    // Ленивая проверка: у подавляющего большинства проектов `DATABASE_URL`
    // в наборе нет вовсе, и лишний запрос к `databases` им не нужен.
    managed ??=
      db
        .select({ id: databases.id })
        .from(databases)
        .where(eq(databases.projectId, projectId))
        .get() !== undefined;
    return managed ? 'platform' : 'owner';
  };
}

export function getProjectEnvVars(db: DbClient, projectId: string, serviceId?: string | null) {
  const rows = resolveEnvRows(db, projectId, serviceId);
  const originOf = envOrigin(db, projectId);

  return rows.map((r) => ({
    id: r.id,
    projectId: r.projectId,
    // NULL = shared project var (inherited); a service id = the service's own
    // override. Callers use this to distinguish inherited from own rows in a
    // merged (serviceId given) response — see resolveEnvRows above.
    serviceId: r.serviceId,
    key: r.key,
    value: r.isSecret ? '••••••••' : decrypt(r.encryptedValue, encryptionKey()),
    isSecret: r.isSecret,
    buildExposed: r.buildExposed,
    origin: originOf(r.key),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }));
}

const ENV_MASK = '••••••••';

/**
 * Set ONE project-wide env var without touching the others (task П6).
 *
 * Deliberately built ON TOP of `setProjectEnvVars` rather than beside it: that
 * function is what the editor calls, and it owns two behaviours a hand-rolled
 * INSERT … ON CONFLICT here would quietly lose — the `envUpdatedAt` bump that
 * makes the next same-SHA deploy rebuild (env-stale), and the mask contract
 * (`••••••••` means "unchanged", never "encrypt these bullets"). Reading the
 * masked view back and handing it straight to the full replace is exactly what
 * the editor does when the user changes one field, so the same code path runs.
 *
 * Scope is the project-wide set (`service_id IS NULL`) on purpose: a managed
 * database belongs to the project, not to one of its services, and every
 * service resolves shared rows (`resolveEnvRows`).
 */
export function upsertProjectEnvVar(
  db: DbClient,
  projectId: string,
  key: string,
  value: string,
  opts: { isSecret?: boolean; buildExposed?: boolean } = {},
): void {
  const kept = getProjectEnvVars(db, projectId)
    .filter((v) => v.key !== key)
    .map((v) => ({
      key: v.key,
      value: v.value,
      isSecret: v.isSecret,
      buildExposed: v.buildExposed,
    }));
  kept.push({
    key,
    value,
    isSecret: opts.isSecret ?? true,
    buildExposed: opts.buildExposed ?? false,
  });
  setProjectEnvVars(db, projectId, kept, null);
}

/** The mirror of `upsertProjectEnvVar`: drop one project-wide key, keep the rest. */
export function removeProjectEnvVar(db: DbClient, projectId: string, key: string): boolean {
  const all = getProjectEnvVars(db, projectId);
  if (!all.some((v) => v.key === key)) return false;
  setProjectEnvVars(
    db,
    projectId,
    all
      .filter((v) => v.key !== key)
      .map((v) => ({
        key: v.key,
        value: v.value,
        isSecret: v.isSecret,
        buildExposed: v.buildExposed,
      })),
    null,
  );
  return true;
}

/**
 * Full replace of a project's env vars from the editor's payload.
 *
 * Two data-loss bugs this guards against (AUDIT T1.1 / T1.2):
 * - A secret is shown in the UI as the mask `••••••••`. If the value comes back
 *   as the mask it means "unchanged" — we must KEEP the stored ciphertext, never
 *   `encrypt('••••••••')` (which silently wiped every secret on any save).
 * - Keys the user removed in the editor are simply absent from the payload; a
 *   full replace (delete-all then insert the desired set) actually deletes them,
 *   instead of leaving orphans that get re-injected at deploy time.
 */
export function setProjectEnvVars(
  db: DbClient,
  projectId: string,
  vars: UpdateEnvVarsInput,
  serviceId?: string | null,
) {
  const key = encryptionKey();
  // Normalize a falsy serviceId (undefined OR empty string) -> null so the
  // scope filter below is unambiguous; this replaces ONLY the (projectId,
  // serviceId) set — other services' (and the shared) sets are untouched.
  // Must match the READ path's `!serviceId` test (resolveEnvRows) exactly:
  // `?? null` left an empty-string serviceId as its own phantom scope on write
  // while the read path folded it into shared, so a PUT with serviceId='' wrote
  // rows a subsequent GET could never see (review M-2). `|| null` unifies both.
  const scopeId = serviceId || null;
  const scopeFilter = and(
    eq(envVariables.projectId, projectId),
    scopeId === null ? isNull(envVariables.serviceId) : eq(envVariables.serviceId, scopeId),
  );

  db.transaction((tx) => {
    const existing = new Map(
      tx
        .select()
        .from(envVariables)
        .where(scopeFilter)
        .all()
        .map((r) => [r.key, r]),
    );

    tx.delete(envVariables).where(scopeFilter).run();

    for (const v of vars) {
      const prior = existing.get(v.key);
      const encryptedValue =
        v.value === ENV_MASK && prior ? prior.encryptedValue : encrypt(v.value, key);
      tx.insert(envVariables)
        .values({
          projectId,
          serviceId: scopeId,
          key: v.key,
          encryptedValue,
          isSecret: v.isSecret ?? prior?.isSecret ?? true,
          buildExposed: v.buildExposed ?? prior?.buildExposed ?? false,
        })
        .run();
    }

    // Bump on EVERY call — including an empty `vars` set — so a var deletion
    // (the last row removed) still moves this marker. Without this, a full
    // replace down to zero rows leaves no env_variables row to carry a
    // timestamp, and a later same-SHA redeploy can't tell the env changed.
    // Same transaction as the delete+insert above, so it's atomic with it.
    //
    // strftime with %f rather than datetime('now'): the deploy pipeline compares
    // this marker against deployments.finished_at, which is written by JS as
    // `new Date().toISOString()` (millisecond precision, 'T'/'Z'). datetime()
    // truncates to the second AND uses a space separator, so an env change made
    // in the same second as the previous deploy's finish recorded as *earlier*
    // than that deploy — and the same-SHA rebuild it exists to trigger silently
    // did not happen. This format is byte-compatible with toISOString().
    tx.update(projects)
      .set({ envUpdatedAt: sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))` })
      .where(eq(projects.id, projectId))
      .run();
  });
}
