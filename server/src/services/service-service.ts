import { eq, sql } from 'drizzle-orm';
import { services, projects, servers, serviceResolveOrder } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Service } from '@fd/shared';
import { getExecutor, type Executor, type PrivateKeyResolver } from '../lib/executor/index.js';
import { readUnitJournalTail } from '../pipeline/journal-tail.js';
import { removeUnit, unitDetailedProps, type UnitDetail } from '../pipeline/systemd-unit.js';
import { projectPaths, serviceEnvPath } from '../pipeline/release.js';

export type ServiceRow = typeof services.$inferSelect;

/**
 * Зеркало `serviceNameSchema` (`packages/shared/src/validators/service.ts`) —
 * метка DNS, без хвостового дефиса (§3.51). Спрашивается ТОЛЬКО в
 * `createService`, то есть только у новых имён: живой сервис, названный `api-`
 * до этой правки, продолжает деплоиться — его имя лежит в имени systemd-юнита
 * на чужом сервере, и менять правило задним числом нельзя.
 */
const SERVICE_NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const MAX_NAME_LEN = 32;
export const MAX_SERVICES_PER_PROJECT = 10;

/**
 * Maps a DB row to the public `Service` DTO (D-P3-1): drops `serverId` — a
 * denormalized, server-internal field the API surface never exposed for
 * `services`. Used by every route/service-consumer that hands a service row
 * to an HTTP response (routes/projects.ts, project-service.ts's `getProject`).
 */
export function toServiceDto(row: ServiceRow): Service {
  const { serverId: _serverId, ...dto } = row;
  return dto;
}

/**
 * D-P2-3: the systemd unit / db `serviceName` a service gets. `'app'` is a
 * special case — it reuses the legacy `fd-<project>` unit name (no `-app`
 * suffix) so a project's first/primary service can be renamed from a
 * pre-multiservice deploy without pulling a live unit out from under it. Any
 * other name gets `fd-<project>-<name>`.
 *
 * **Двойной префикс `fd-fd-…` (§3.47/#12) чинится НЕ здесь — и здесь его
 * чинить нельзя.** Проект, названный `fd-test-worker`, получает юнит
 * `fd-fd-test-worker`, потому что префикс добавляется безусловно. Соблазн
 * «не добавлять, если имя уже начинается с `fd-`» разбивается о то, что
 * производителей этого префикса ШЕСТЬ, и они обязаны отвечать ОДИНАКОВО:
 * эта функция (сервис, заведённый через панель), `resolveServices`
 * (`packages/shared/src/config/frostdeploy-config.ts` — два места: legacy и
 * новая запись `services[]`, именно они и породили живой `fd-fd-…`),
 * `createProject` (`server/src/services/project-service.ts`,
 * `projects.service_name`), `deriveUnixUser`
 * (`server/src/pipeline/unix-user.ts`) и `scripts/fd-restore-apply` (выводит
 * группу `fd-<slug>` сам, без нашего кода). Починка одного места разводит
 * правило на два: строка, заведённая панелью, называлась бы иначе, чем
 * строка, заведённая деплоем того же проекта.
 *
 * И главное — `deriveUnixUser` спрашивают для УЖЕ ЖИВЫХ проектов на каждом
 * деплое (`project.unixUser ?? deriveUnixUser(project.name)`; на стенде у всех
 * проектов колонка пуста, QA F-22). Сменить там правило значит сменить
 * владельца дерева и учётку сборки под работающим сайтом, оставив на чужой
 * машине сироту-аккаунт — ровно то, что запрещает «на диске не меняется
 * ничего» (AGENTS.md).
 *
 * Безопасное решение лежит НЕ в выводе имени, а во ВХОДЕ: запретить имя
 * проекта, начинающееся с `fd-`, там же, где живёт `RESERVED_PROJECT_NAMES`
 * (`packages/shared/src/validators/project.ts`). Тогда класс исчезает для
 * новых проектов, а ни один байт на диске у существующих не меняется.
 */
export function deriveServiceName(projectName: string, serviceEntryName: string): string {
  return serviceEntryName === 'app' ? `fd-${projectName}` : `fd-${projectName}-${serviceEntryName}`;
}

export function listServices(db: DbClient, projectId: string): ServiceRow[] {
  return (
    db
      .select()
      .from(services)
      .where(eq(services.projectId, projectId))
      // Порядок разрешения — общий на весь продукт (`serviceResolveOrder` в
      // packages/db/src/schema/services.ts): сначала файловый `sort_order`,
      // затем прежний тайбрейк createdAt+rowid. Тот же ORDER BY у пайплайна и
      // у collectServerSites — иначе «кто primary» зависит от того, кто спросил.
      .orderBy(...serviceResolveOrder)
      .all()
  );
}

export interface CreateServiceInput {
  projectId: string;
  name: string;
  runtime: 'static' | 'node' | 'python';
  role?: 'web' | 'worker';
  rootDir?: string | null;
  buildCmd?: string | null;
  startCmd?: string | null;
  outputDir?: string | null;
  healthcheckPath?: string;
  install?: string;
  domain?: string | null;
  memMax?: string | null;
  cpuQuota?: string | null;
  limitNofile?: number | null;
  extraPath?: string | null;
  nodeVersion?: string | null;
  pythonVersion?: string | null;
}

export function createService(db: DbClient, input: CreateServiceInput): ServiceRow {
  const project = db.select().from(projects).where(eq(projects.id, input.projectId)).get();
  if (!project) {
    throw new Error(`Project ${input.projectId} not found`);
  }

  if (!SERVICE_NAME_RE.test(input.name) || input.name.length > MAX_NAME_LEN) {
    throw new Error(
      `Service name '${input.name}' is invalid — must match ${SERVICE_NAME_RE} and be at most ${MAX_NAME_LEN} characters`,
    );
  }

  const siblings = db
    .select({ name: services.name, sortOrder: services.sortOrder })
    .from(services)
    .where(eq(services.projectId, input.projectId))
    .all();

  if (siblings.length >= MAX_SERVICES_PER_PROJECT) {
    throw new Error(`Project already has the maximum of ${MAX_SERVICES_PER_PROJECT} services`);
  }
  if (siblings.some((s) => s.name === input.name)) {
    throw new Error(`A service named '${input.name}' already exists on this project`);
  }

  // В КОНЕЦ списка, а не в начало. Сервис, заведённый руками через панель,
  // не имеет права отобрать платформенный адрес у уже работающего primary
  // (инвариант 19 карты docs/map/pipeline.md): с дефолтным `sortOrder = 0` он
  // делил бы первое место со всеми строками, которых деплой ещё не
  // пронумеровал, и тайбрейк по createdAt поставил бы его... последним — а вот
  // рядом с пронумерованными (1, 2, …) он оказался бы ПЕРВЫМ. Следующий деплой
  // всё равно перепишет номера из файла; до него порядок обязан быть тем же,
  // что владелец видит в панели.
  //
  // Пустой проект — отдельная ветка ради одного: чтобы нумерация панельных и
  // деплойных строк жила в ОДНОМ пространстве. `ensureServiceRow` нумерует
  // список файла с нуля, `createProject` кладёт свою строку `app` с нулём —
  // и первый панельный сервис проекта, у которого строк ещё нет, обязан
  // получить тот же ноль, а не единицу. На относительный порядок это не
  // влияет никогда (сравнивать не с чем), но избавляет от двух шкал, которые
  // потом пришлось бы держать в голове при каждом чтении колонки.
  const sortOrder =
    siblings.length === 0 ? 0 : siblings.reduce((max, s) => Math.max(max, s.sortOrder), 0) + 1;

  return db
    .insert(services)
    .values({
      projectId: input.projectId,
      serverId: project.serverId,
      name: input.name,
      sortOrder,
      runtime: input.runtime,
      role: input.role ?? 'web',
      rootDir: input.rootDir ?? null,
      buildCmd: input.buildCmd ?? null,
      install: input.install ?? 'auto',
      outputDir: input.outputDir ?? null,
      startCmd: input.startCmd ?? null,
      healthcheckPath: input.healthcheckPath ?? '/',
      port: null,
      serviceName: deriveServiceName(project.name, input.name),
      domain: input.domain ?? null,
      memMax: input.memMax ?? null,
      cpuQuota: input.cpuQuota ?? null,
      limitNofile: input.limitNofile ?? null,
      extraPath: input.extraPath ?? null,
      nodeVersion: input.nodeVersion ?? null,
      pythonVersion: input.pythonVersion ?? null,
    })
    .returning()
    .get();
}

/**
 * Переставить сервисы проекта (§9.6): `sort_order` = позиция в `orderedIds`.
 *
 * Зачем это вообще нужно. До §9.6 колонку писал ТОЛЬКО деплой
 * (`ensureServiceRow` из позиции сервиса в `services[]` файла), и у проекта,
 * ведомого БД — репозиторий без `frostdeploy.json`, поток мастера, — сменить
 * primary было нечем: платформенный адрес `<проект>.<платформа>` навсегда
 * доставался тому, кто первым попал в список.
 *
 * **Файл остаётся авторитетным, и это не компромисс, а инвариант 19.**
 * Репозиторий, объявивший `services[]`, перенумерует строки на следующем же
 * деплое — то есть здешняя перестановка живёт до него. Честнее так, чем
 * запрещать перестановку вовсе: у проекта БЕЗ файла деплою нечего писать, и
 * порядок остаётся ровно тем, который выбрал владелец. Панель обязана сказать
 * это словами рядом с кнопкой (доля UI-агента).
 *
 * Список обязан содержать ВСЕ строки проекта ровно по разу: частичная
 * перестановка означала бы, что номера неназванных строк выбирает эта
 * функция, — а от номеров зависит, кто держит платформенный адрес.
 *
 * Вызывающий ОБЯЗАН применить конфиг Caddy после успеха: множество адресов
 * меняется (primary переносит на себя платформенный адрес и домены проекта),
 * а конфиг рендерится из строк БД целиком — инвариант 1 карты
 * docs/map/caddy-domains.md.
 */
export function reorderServices(
  db: DbClient,
  projectId: string,
  orderedIds: string[],
): ServiceRow[] {
  const existing = listServices(db, projectId);
  const existingIds = new Set(existing.map((s) => s.id));

  if (orderedIds.length !== existing.length || new Set(orderedIds).size !== orderedIds.length) {
    throw new Error(
      `Order must list each of the project's ${existing.length} services exactly once`,
    );
  }
  for (const id of orderedIds) {
    if (!existingIds.has(id)) {
      throw new Error(`Service '${id}' does not belong to this project`);
    }
  }

  // Нумерация с нуля — в том же пространстве, что у `ensureServiceRow`
  // (позиции файла) и у `createProject` (строка `app` с нулём).
  orderedIds.forEach((id, index) => {
    db.update(services)
      .set({ sortOrder: index, updatedAt: sql`(datetime('now'))` })
      .where(eq(services.id, id))
      .run();
  });

  return listServices(db, projectId);
}

/**
 * `name`/`runtime`/`role` are accepted here ONLY so a caller can pass its
 * full read-modify-write object without pre-filtering; supplying a value
 * that actually DIFFERS from the stored one throws (v1: immutable — role is
 * derived by the pipeline from `frostdeploy.json`, renaming would orphan the
 * live systemd unit / serviceName).
 */
export interface UpdateServiceInput {
  name?: string;
  runtime?: string;
  role?: string;
  rootDir?: string | null;
  buildCmd?: string | null;
  startCmd?: string | null;
  outputDir?: string | null;
  healthcheckPath?: string;
  install?: string;
  domain?: string | null;
  memMax?: string | null;
  cpuQuota?: string | null;
  limitNofile?: number | null;
  extraPath?: string | null;
  nodeVersion?: string | null;
  pythonVersion?: string | null;
}

const IMMUTABLE_FIELDS = ['name', 'runtime', 'role'] as const;
const PATCHABLE_FIELDS = [
  'rootDir',
  'buildCmd',
  'startCmd',
  'outputDir',
  'healthcheckPath',
  'install',
  'domain',
  'memMax',
  'cpuQuota',
  'limitNofile',
  'extraPath',
  'nodeVersion',
  'pythonVersion',
] as const;

export function updateService(
  db: DbClient,
  id: string,
  patch: UpdateServiceInput,
): ServiceRow | null {
  const existing = db.select().from(services).where(eq(services.id, id)).get();
  if (!existing) return null;

  for (const field of IMMUTABLE_FIELDS) {
    const value = patch[field];
    if (value !== undefined && value !== existing[field]) {
      throw new Error(`Service '${field}' cannot be changed after creation`);
    }
  }

  const fields: Record<string, unknown> = {};
  for (const key of PATCHABLE_FIELDS) {
    if (patch[key] !== undefined) fields[key] = patch[key];
  }

  return (
    db
      .update(services)
      /**
       * `configDirty` — чтобы следующий деплой не пропустил правку (MS-F10).
       * Ставится на ЛЮБОЕ изменение из `PATCHABLE_FIELDS`: все они попадают в
       * юнит, в команду сборки или в маршрут, то есть требуют развёртывания,
       * чтобы стать правдой на машине.
       */
      .set({ ...fields, configDirty: true, updatedAt: sql`(datetime('now'))` })
      .where(eq(services.id, id))
      .returning()
      .get() ?? null
  );
}

/**
 * Removes a service: its systemd unit (owner servers, process runtimes only
 * — mirrors `deleteProject`'s executor pattern, best-effort/non-blocking on
 * cleanup failure), its env file on disk and its DB row. Env vars scoped to
 * this service are removed by the `env_variables.service_id` FK's
 * `ON DELETE CASCADE`. The LAST service of a project can't be deleted (delete
 * the project instead).
 *
 * MS-F8: файл `shared/env/<сервис>.env` раньше оставался. Строки в БД
 * действительно уносил каскад, а КОПИЯ тех же значений на диске — нет, и
 * лежала она там, где её видит группа проекта, то есть остальные его сервисы.
 * Для воркера из фикстуры это пара служебных переменных, для настоящего
 * сервиса — его секреты, которые владелец считает удалёнными. Тот же класс,
 * что PLT-F19 (удаление проекта оставляло unix-учётку сборщика): снос знает
 * не про все следы, которые оставил деплой.
 */
export async function deleteService(
  db: DbClient,
  id: string,
  resolvePrivateKey: PrivateKeyResolver,
): Promise<boolean> {
  const service = db.select().from(services).where(eq(services.id, id)).get();
  if (!service) return false;

  const siblingCount = db
    .select({ id: services.id })
    .from(services)
    .where(eq(services.projectId, service.projectId))
    .all().length;
  if (siblingCount <= 1) {
    throw new Error('Cannot delete the last service of a project — delete the project instead');
  }

  const server = db.select().from(servers).where(eq(servers.id, service.serverId)).get();
  // Guest mode retired 2026-08-13 — branch kept for existing rows; do not extend.
  if (server && server.profile !== 'guest') {
    try {
      const executor = await getExecutor(server, resolvePrivateKey);
      if (service.runtime !== 'static') {
        await removeUnit(executor, service.serviceName);
      }
      // Путь строится тем же `serviceEnvPath`, которым его писал деплой:
      // разойдись они, снос удалял бы не тот файл — или ничей.
      const project = db
        .select({ baseDir: projects.baseDir })
        .from(projects)
        .where(eq(projects.id, service.projectId))
        .get();
      if (project?.baseDir) {
        await executor.exec('rm', [
          '-f',
          serviceEnvPath(projectPaths(project.baseDir), service.name),
        ]);
      }
    } catch (err) {
      console.warn(`[service] Cleanup failed for ${service.serviceName}:`, err);
    }
  }

  const result = db.delete(services).where(eq(services.id, id)).run();
  return result.changes > 0;
}

/** Live unit snapshot, or an explicit reason there is none to fetch (Task 4.2). */
export type UnitStatusResult = { unit: null; reason: 'static' | 'guest' } | { unit: UnitDetail };

/**
 * Thin wrapper over `getExecutor` + `unitDetailedProps` for the service
 * detail page's live "Процесс" panel. Mirrors `deleteService`'s
 * server-lookup/executor pattern, but read-only and with no
 * best-effort/swallow-errors behavior — a connection failure here is the
 * caller's (route's) to turn into a 502, not something to silently hide.
 *
 * Static services have no process — `{ unit: null, reason: 'static' }`
 * regardless of server profile. A guest server is foreign infra the panel
 * never SSHes into for status checks — `{ unit: null, reason: 'guest' }`,
 * checked before any executor is created (no connection attempt at all).
 */
export async function getServiceUnitStatus(
  db: DbClient,
  service: ServiceRow,
  resolvePrivateKey: PrivateKeyResolver,
): Promise<UnitStatusResult> {
  if (service.runtime === 'static') {
    return { unit: null, reason: 'static' };
  }

  const server = db.select().from(servers).where(eq(servers.id, service.serverId)).get();
  // Guest mode retired 2026-08-13 — branch kept for existing rows; do not extend.
  if (!server || server.profile === 'guest') {
    return { unit: null, reason: 'guest' };
  }

  const executor = await getExecutor(server, resolvePrivateKey);
  const unit = await unitDetailedProps(executor, service.serviceName);
  return { unit };
}

/**
 * Журнал юнита — С ТОГО ХОСТА, ГДЕ ЮНИТ ЖИВЁТ (ROADMAP §3.50).
 *
 * До 2026-09-03 вкладка «Приложение» читала журнал через локальный
 * `execFileSync('journalctl', …)` в `system-service.ts`. Для проекта на
 * УДАЛЁННОМ сервере это значило, что панель показывает журнал СВОЕГО хоста, а
 * не хоста проекта: в лучшем случае пустоту, в худшем — строки чужого сервиса
 * с тем же именем, пока владелец уверен, что смотрит логи своего сайта.
 * Частично это компенсировала волна 2 (§3.38а: хвост журнала попадает в лог
 * деплоя при провале health-check — но только на провале и только через
 * деплой); вкладка ВНЕ деплоя врала по-прежнему.
 *
 * Чтение идёт тем же `readUnitJournalTail`, что и хвост при провале
 * health-check (`server/src/pipeline/journal-tail.ts`): одна функция на оба
 * пути — иначе панель показывала бы одни строки в логе деплоя и другие на
 * вкладке. Побочная выгода, которой у локального чтения не было вовсе:
 * редакция секретов. Журнал — это stdout ЧУЖОГО приложения, и «упал и
 * напечатал конфиг» одна из типовых причин крэша.
 *
 * **Кто имеет право быть прочитанным — решает БД, а не имя в URL.** Маршрут
 * по-прежнему проверяет форму имени (`SERVICE_NAME_PATTERN`, из-за чего юнит
 * самой панели `frostdeploy` и шаблонный `fd-backup@` недостижимы структурно),
 * но одной формы мало: она не отвечает на вопрос, НА КАКОМ хосте читать. Ответ
 * даёт строка `services` или `projects` с таким `service_name` — и он же
 * сужает маршрут: имя правильной формы, которого панель не знает, теперь не
 * читается нигде вместо «читается на хосте панели».
 */

/** Где живёт юнит с данным именем — или почему на этот вопрос нет ответа. */
export type UnitLocation =
  | { kind: 'ok'; serverId: string; projectId: string }
  /** Панель не знает такого юнита — ни строкой сервиса, ни строкой проекта. */
  | { kind: 'not_found' }
  /** Имя занято на нескольких серверах: без `projectId` выбирать нельзя. */
  | { kind: 'ambiguous'; projectIds: string[] };

/**
 * Найти хост юнита по его имени.
 *
 * Источников ДВА, и оба обязательны. `services.service_name` — основной;
 * `projects.service_name` нужен для проектов, у которых строки сервиса ещё нет
 * (создан, но ни разу не задеплоен: строку заводит `ensureServiceRow`), — и
 * именно это имя панель кладёт в URL вкладки «Логи» (`project.serviceName`).
 *
 * Уникальность обеих колонок — в пределах СЕРВЕРА
 * (`unique(server_id, service_name)`), поэтому один и тот же `fd-<проект>` на
 * двух разных серверах законен. Молча выбрать первого попавшегося значило бы
 * вернуться к исходному дефекту другим путём — поэтому неоднозначность здесь
 * явная, а разрешает её вызывающий, передав `projectId`.
 */
export function locateServiceUnit(db: DbClient, unit: string, projectId?: string): UnitLocation {
  const fromServices = db
    .select({ serverId: services.serverId, projectId: services.projectId })
    .from(services)
    .where(eq(services.serviceName, unit))
    .all();
  const fromProjects = db
    .select({ serverId: projects.serverId, projectId: projects.id })
    .from(projects)
    .where(eq(projects.serviceName, unit))
    .all();

  const rows = [...fromServices, ...fromProjects].filter(
    (r) => projectId === undefined || r.projectId === projectId,
  );
  if (rows.length === 0) return { kind: 'not_found' };

  const serverIds = [...new Set(rows.map((r) => r.serverId))];
  if (serverIds.length > 1) {
    return { kind: 'ambiguous', projectIds: [...new Set(rows.map((r) => r.projectId))] };
  }
  return { kind: 'ok', serverId: serverIds[0]!, projectId: rows[0]!.projectId };
}

export type ServiceLogsResult =
  | { kind: 'ok'; logs: string[] }
  | { kind: 'not_found' }
  | { kind: 'ambiguous'; projectIds: string[] };

export interface ServiceLogsOpts {
  lines: number;
  resolvePrivateKey: PrivateKeyResolver;
  /** Сузить поиск юнита до одного проекта; снимает неоднозначность имён. */
  projectId?: string;
}

/**
 * Прочитать журнал юнита проекта. Никогда не бросает из-за недоступности
 * журнала: «нет systemd / нет прав / отвалился SSH» — это ОДНА строка в
 * ответе, а не 500. Вкладка логов, отвечающая ошибкой на живой сайт, ничем не
 * лучше вкладки, показывающей чужой журнал.
 */
export async function getServiceUnitLogs(
  db: DbClient,
  unit: string,
  opts: ServiceLogsOpts,
): Promise<ServiceLogsResult> {
  const located = locateServiceUnit(db, unit, opts.projectId);
  if (located.kind !== 'ok') return located;

  const server = db.select().from(servers).where(eq(servers.id, located.serverId)).get();
  if (!server) return { kind: 'not_found' };
  // Guest mode retired 2026-08-13 — branch kept for existing rows; do not extend.
  // Чужая инфраструктура: панель не ставит там юнитов и не ходит за их логами.
  if (server.profile === 'guest') {
    return {
      kind: 'ok',
      logs: [`Журнал недоступен: ${server.host} — guest-сервер, юнитов там нет`],
    };
  }

  let executor: Executor;
  try {
    executor = await getExecutor(server, opts.resolvePrivateKey);
  } catch (err) {
    return {
      kind: 'ok',
      logs: [`Журнал недоступен: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  const { lines: tail, unavailable } = await readUnitJournalTail(executor, unit, opts.lines);
  if (unavailable !== undefined) {
    return { kind: 'ok', logs: [`Журнал юнита ${unit} недоступен: ${unavailable}`] };
  }
  return { kind: 'ok', logs: tail };
}
