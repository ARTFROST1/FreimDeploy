import { sqliteTable, text, integer, index, unique } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { servers } from './servers';
import { clients } from './clients';
import { randomHex } from '../utils';

/**
 * Phase 4 Task 1 column audit (2026-07-25, doc/superpowers/sdd/task-p4-1-report.md
 * has the full grep-by-file table). Every per-service column below
 * (kind, port, framework, buildCmd, startCmd, outputDir, rootDir, serviceName,
 * memMax, cpuQuota, limitNofile, extraPath, runUser, appRuntime, role, domain)
 * is still READ by live code — none are dead:
 *
 * - `kind`/`port` are MIRRORED: for multi-service projects, deploy-pipeline.ts
 *   overwrites them from the primary service on every deploy purely so legacy
 *   readers (collectServerSites/caddy-service, the UI, allocatePort's
 *   collision check) keep working without knowing about `services` (D-P2-5).
 * - The rest are the LEGACY SOURCE OF TRUTH: resolveDeployConfig /
 *   resolveServices (packages/shared/src/config/frostdeploy-config.ts) read
 *   them directly for single-service (legacy) projects — multi-service
 *   projects source the equivalent fields from the `services` table instead.
 *   The project-settings/new-project UI pages read and write them directly
 *   for the same reason.
 *
 * Conclusion: a full table-rebuild (dropping these in favor of `services`
 * only) is deferred until nothing reads projects.<col> directly anymore —
 * see docs/superpowers/ROADMAP.md §9.2 for the preconditions. Do not add a
 * migration here without first re-running the grep audit.
 */
export const projects = sqliteTable(
  'projects',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => randomHex(8)),
    name: text('name').notNull(),
    serverId: text('server_id')
      .notNull()
      .references(() => servers.id),
    clientId: text('client_id').references(() => clients.id, {
      onDelete: 'set null',
    }),
    repoUrl: text('repo_url').notNull(),
    /**
     * Числовой id репозитория на GitHub — личность, которую не меняют ни
     * перенос на другой аккаунт, ни переименование (миграция 0037, §4.3).
     * `repo_url` выше такой устойчивостью не обладает, а сверка пуша с
     * проектом шла именно по нему: имя менялось, `git fetch` продолжал
     * работать через редирект, и автодеплой умирал молча.
     *
     * null — «ещё не выяснено», и это состояние рабочее, а не поломанное:
     * строка могла быть заведена до 0037, а спросить GitHub можно не всегда
     * (нет сети, App не настроен, репозиторий вне установки). Всё, что этой
     * колонкой пользуется, обязано уметь жить с null и падать на сверку по
     * имени.
     */
    githubRepoId: integer('github_repo_id'),
    branch: text('branch').notNull().default('main'),
    domain: text('domain'),
    /**
     * static — pure files behind Caddy file_server: no port, no systemd unit.
     * node   — any long-running process (Astro SSR/hybrid, Express, Next...).
     */
    kind: text('kind', { enum: ['static', 'node'] }).notNull(),
    /** systemd is the only implemented runtime; docker is reserved. */
    runtime: text('runtime', { enum: ['systemd', 'docker'] })
      .notNull()
      .default('systemd'),
    /**
     * Language/process runtime the project's code runs under (static | node |
     * python — doc/superpowers/specs/2026-07-24-multiservice-projects-design.md
     * §5). Named `appRuntime`, NOT `runtime`, to avoid colliding with the
     * `runtime` column above (which is the unrelated systemd|docker execution
     * mechanism). null on rows created before this column existed;
     * resolveDeployConfig falls back to kind-derived static/node in that case.
     */
    appRuntime: text('app_runtime', { enum: ['static', 'node', 'python'] }),
    /** web = long-running server (has a port/domain); worker = background process, neither. */
    role: text('role', { enum: ['web', 'worker'] })
      .notNull()
      .default('web'),
    /** Allocated from the server's port range; null for kind=static. */
    port: integer('port'),
    framework: text('framework'),
    buildCmd: text('build_cmd'),
    startCmd: text('start_cmd'),
    outputDir: text('output_dir').default('dist'),
    rootDir: text('root_dir'),
    /** Base dir on the target server: <baseDir>/{src,releases,current,shared,logs} */
    baseDir: text('base_dir').notNull(),
    /**
     * GUEST servers only (doc/V2-PLAN.md §13.3): the foreign docroot the built
     * site is rsync'd into (e.g. /var/www/dikvi.ru/data/www). null for owner
     * servers, where Caddy serves from the atomic-release `current` symlink.
     * Guest mode retired 2026-08-13 — column kept for existing rows only.
     */
    deployTarget: text('deploy_target'),
    serviceName: text('service_name').notNull(),
    currentSha: text('current_sha'),
    /** Extra Caddyfile fragment (redirects, headers) merged into the site route */
    caddyExtra: text('caddy_extra'),
    extraPath: text('extra_path'),
    /**
     * Per-site unix user the service runs as on OWNER servers (multitenant
     * isolation, doc/V2-PLAN.md §13.4). `fd-<name>`, nologin. null = legacy
     * shared user. Applies to kind=node (static is served by Caddy).
     */
    unixUser: text('unix_user'),
    runUser: text('run_user'),
    limitNofile: integer('limit_nofile'),
    /** systemd MemoryMax, e.g. "512M" / "2G" (null = unlimited) */
    memMax: text('mem_max'),
    /** systemd CPUQuota, e.g. "50%" / "150%" (null = unlimited) */
    cpuQuota: text('cpu_quota'),
    /**
     * SHA-256 hash of the client-portal's per-project API key (never the
     * plaintext — see server/src/lib/crypto.ts hashApiKey/verifyApiKey).
     * null = no client-portal access has been issued for this project.
     */
    portalApiKeyHash: text('portal_api_key_hash'),
    status: text('status', {
      enum: ['created', 'active', 'deploying', 'error', 'stopped'],
    })
      .notNull()
      .default('created'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    /**
     * Bumped to datetime('now') on EVERY setProjectEnvVars call — including a
     * PUT with an empty var set — in the same transaction as the delete+insert
     * (project-service.ts). Exists because max(updated_at) over env_variables
     * rows can't detect "the last var was deleted": a full-replace with zero
     * rows leaves no row to carry a timestamp. Later tasks compare this
     * against the last-deployed SHA's env snapshot to force a rebuild when env
     * changed but the SHA didn't. null = env vars never touched.
     */
    envUpdatedAt: text('env_updated_at'),
    /**
     * Ciphertext of the git-push webhook's shared secret (server/src/lib/crypto.ts
     * `encrypt`/`decrypt`, same envelope as env vars and SSH keys) — never the
     * plaintext. null = no webhook secret issued yet. Set/rotated by
     * `POST /:id/webhook-secret`, which is the only place the plaintext is ever
     * shown (once). Migration 0025 (task П1, 2026-08-24).
     */
    webhookSecret: text('webhook_secret'),
    /** Off by default: a webhook POST is rejected unless this is true (P1 spec). */
    autoDeploy: integer('auto_deploy', { mode: 'boolean' }).notNull().default(false),
    /** null = the webhook deploys pushes to the project's own `branch` column. */
    autoDeployBranch: text('auto_deploy_branch'),
  },
  (table) => [
    index('idx_projects_status').on(table.status),
    index('idx_projects_server').on(table.serverId),
    // name is the filesystem/systemd namespace key — unique per server, not globally
    unique('uq_projects_server_name').on(table.serverId, table.name),
    // ports collide only within one server
    unique('uq_projects_server_port').on(table.serverId, table.port),
    unique('uq_projects_server_service').on(table.serverId, table.serviceName),
  ],
);
