import { sqliteTable, text, integer, index, unique } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { projects } from './projects';
import { servers } from './servers';
import { randomHex } from '../utils';

/**
 * One project can hold N services (multiservice model, spec §4.1): each
 * service is its own deployable unit — own runtime, port, systemd unit
 * (`fd-<project>-<service>`), health check. A legacy (pre-multiservice)
 * project backfills to exactly one row named `app` (Phase 2 Task 2).
 */
export const services = sqliteTable(
  'services',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => randomHex(8)),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Denormalized from projects.serverId: services never move between servers on their own. */
    serverId: text('server_id')
      .notNull()
      .references(() => servers.id),
    /** Service key within the project, e.g. "app", "api", "worker". */
    name: text('name').notNull(),
    runtime: text('runtime', { enum: ['static', 'node', 'python'] }).notNull(),
    /** web = long-running server (has a port/domain); worker = background process, neither. */
    role: text('role', { enum: ['web', 'worker'] })
      .notNull()
      .default('web'),
    rootDir: text('root_dir'),
    buildCmd: text('build_cmd'),
    install: text('install').notNull().default('auto'),
    outputDir: text('output_dir'),
    startCmd: text('start_cmd'),
    healthcheckPath: text('healthcheck_path').notNull().default('/'),
    /** Allocated from the server's port range; null for runtime=static / role=worker. */
    port: integer('port'),
    serviceName: text('service_name').notNull(),
    /** Additional address for this service; the project's primary service also gets <project>.<platform> + project-level domains. */
    domain: text('domain'),
    /** systemd MemoryMax, e.g. "512M" / "2G" (null = unlimited) */
    memMax: text('mem_max'),
    /** systemd CPUQuota, e.g. "50%" / "150%" (null = unlimited) */
    cpuQuota: text('cpu_quota'),
    limitNofile: integer('limit_nofile'),
    extraPath: text('extra_path'),
    /**
     * `assets` block from frostdeploy.json, as JSON — the static files this
     * (process) service hands to Caddy instead of serving itself. Stored rather
     * than re-read from the repo because Caddy's config is rendered from these
     * rows alone, on every apply, for every project on the server. null = the
     * app serves everything; always null for runtime=static.
     */
    staticAssets: text('static_assets'),
    nodeVersion: text('node_version'),
    pythonVersion: text('python_version'),
    /**
     * Позиция сервиса в `services[]` файла `frostdeploy.json` — то есть
     * ПОРЯДОК, объявленный владельцем репозитория, а не порядок появления
     * строк в БД. Переписывается на КАЖДОМ деплое из разрешённого списка
     * (`ensureServiceRow` в `server/src/pipeline/deploy-pipeline.ts`), поэтому
     * второго источника правды не заводит: файл остаётся авторитетным, колонка
     * — его слепком для тех, кто файла не видит (Caddy рендерит конфиг из
     * строк БД, на любом применении, для всех проектов сервера).
     *
     * От этого порядка зависит primary-сервис (`pickPrimaryOf`): первый
     * `web`/`static` в списке получает платформенный адрес `<project>.<platform>`
     * и домены проекта. `0` по умолчанию — значение всех строк до первого
     * деплоя новой версии: сортировка тогда падает на прежний тайбрейк
     * `created_at, rowid` и ведёт себя ровно как до правки.
     */
    sortOrder: integer('sort_order').notNull().default(0),
    status: text('status', {
      enum: ['created', 'active', 'deploying', 'error', 'stopped'],
    })
      .notNull()
      .default('created'),
    /**
     * Настройки сервиса правили после того, как его развернули (MS-F10).
     *
     * Ставит `updateService`, снимает успешный деплой этого сервиса. Пропуск
     * сборки по совпадению SHA обязан на него смотреть: SHA и переменные при
     * правке команды сборки не меняются, статус остаётся `active`, и без флага
     * деплой отвечал зелёным `success` за 0 мс, оставляя сервис работать по
     * старым настройкам.
     *
     * Флаг, а не отметка времени, и это не вкус: у времени здесь две разные
     * точности (`datetime('now')` округляет до секунды, пайплайн пишет
     * миллисекунды), и первая версия соседнего правила MS-F7 на этом стала
     * гонкой. Флагу сравнивать нечего.
     */
    configDirty: integer('config_dirty', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [
    index('idx_services_project').on(table.projectId),
    // service key is unique within a project
    unique('uq_services_project_name').on(table.projectId, table.name),
    // ports collide only within one server
    unique('uq_services_server_port').on(table.serverId, table.port),
    unique('uq_services_server_service').on(table.serverId, table.serviceName),
  ],
);

/**
 * Единственный правильный `ORDER BY` для строк `services` одного проекта —
 * «порядок разрешения». Все, кто спрашивает «кто у проекта главный», обязаны
 * читать строки именно так, иначе платформенный адрес уедет на один сервис, а
 * панель покажет другой (живой отказ InstaSlider 2026-09-01).
 *
 * Три потребителя: `listServices` (`server/src/services/service-service.ts`),
 * `collectServerSites` (`server/src/services/caddy-service.ts`, там перед этим
 * ещё `services.projectId` — группировка) и `dbServiceRows` в
 * `server/src/pipeline/deploy-pipeline.ts`.
 *
 * - `sort_order` — порядок из `frostdeploy.json`, переписывается на каждом деплое;
 * - `created_at` — прежний порядок; работает как тайбрейк для строк, которых
 *   деплой новой версии ещё не касался (у всех `sort_order = 0`);
 * - `rowid` — у `created_at` разрешение 1 секунда, и сервисы, вставленные в
 *   одном деплое, делят метку; без тайбрейка SQLite волен вернуть их в порядке
 *   индекса (т.е. по имени), и primary становился бы недетерминированным.
 */
export const serviceResolveOrder = [services.sortOrder, services.createdAt, sql`rowid`] as const;
