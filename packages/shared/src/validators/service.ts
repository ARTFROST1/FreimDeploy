import { z } from 'zod/v3';

/**
 * Имя сервиса — это МЕТКА DNS, а не просто слаг (§3.51).
 *
 * Платформенный адрес сервиса — `<сервис>.<проект>.<платформа>`
 * (`serviceAddress` в `server/src/services/caddy-service.ts`), поэтому имя,
 * кончающееся дефисом (`api-`), меткой DNS не является и адреса не получает
 * никогда. Прежний `^[a-z0-9][a-z0-9-]*$` такое имя пропускал: сервис
 * заводился, юнит поднимался, а адрес молча не появлялся — `serviceAddress`
 * отсекал его своим `DNS_LABEL_RE` уже на рендере конфига Caddy, ничего не
 * говоря владельцу. Правило теперь стоит на ВХОДЕ, где владельцу ещё можно
 * назвать причину; проверка в `serviceAddress` остаётся вторым слоем и
 * снимать её нельзя — через неё проходят и имена, заведённые до этой правки.
 *
 * **Ужесточение действует только для НОВЫХ имён.** Имя сервиса участвует в
 * имени systemd-юнита (`fd-<проект>-<сервис>`), то есть это контракт с диском
 * чужого сервера: уже живущий сервис `api-` обязан продолжать деплоиться и
 * перезапускаться. Схема применяется только при СОЗДАНИИ
 * (`createServiceSchema`); ни `updateServiceSchema` (имя иммутабельно), ни
 * резолв `frostdeploy.json`, ни пайплайн существующие строки через неё не
 * гоняют.
 *
 * Mirrors `SERVICE_NAME_RE`/`MAX_NAME_LEN` in server/src/services/service-service.ts.
 */
export const serviceNameSchema = z
  .string()
  .min(1, 'Service name is required')
  .max(32, 'Service name must be 32 characters or less')
  .regex(
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/,
    'Name must be a DNS label: lowercase alphanumeric with hyphens, starting and ending with alphanumeric',
  );

/** systemd resource limits (§13.4): MemoryMax "512M", CPUQuota "50%" */
const memMaxSchema = z.string().regex(/^\d+[KMGT]?$/, 'Memory limit like 512M or 2G');
const cpuQuotaSchema = z.string().regex(/^\d+%$/, 'CPU quota like 50% or 150%');

/**
 * A service's `domain` must be a routable FQDN — the exact rule
 * `caddy-service.ts` `isRoutableDomain` applies (DOMAIN_RE + alphabetic TLD,
 * bare IPv4 rejected), so an unroutable/garbage value can never be persisted
 * and then fed to `renderCaddyConfig` (review I-2). Mirrors the `domain` schema
 * in config/frostdeploy-config.ts and the project `setDomainSchema` route —
 * duplicated rather than imported so this validator stays dependency-free.
 * Uniqueness and reserved-host (panel / cms.<platform>) checks are enforced in
 * the create/patch routes, which have DB + settings access this schema does not.
 */
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
export const serviceDomainSchema = z
  .string()
  .max(253)
  .regex(DOMAIN_RE, 'Must be a valid domain, e.g. api.example.com')
  .refine((v) => !IPV4_RE.test(v), 'Must be a domain name, not a bare IP address')
  .refine((v) => /\.[a-z]{2,}$/i.test(v), 'domain must end in an alphabetic TLD');

/**
 * Every field a service can be created/patched with EXCEPT its identity
 * (`name`/`runtime`/`role`) — those are immutable after creation
 * (service-service.ts's `IMMUTABLE_FIELDS`). Shared between
 * `createServiceSchema` (identity fields required, these optional) and
 * `updateServiceSchema` (ONLY these — see below).
 */
const servicePatchableShape = {
  rootDir: z
    .string()
    .max(255)
    .regex(
      /^(?!.*\.\.)(?!\/)[a-zA-Z0-9][a-zA-Z0-9/_. -]*$/,
      'Invalid path: no ".." or leading "/" allowed',
    )
    .nullable()
    .optional(),
  buildCmd: z.string().nullable().optional(),
  startCmd: z.string().nullable().optional(),
  // Served as a Caddy static root (current/<rootDir>/<outputDir>) — reject any
  // '..' / unsafe chars so a value can never traverse out of the release dir
  // (review I-3). Mirrors config/frostdeploy-config.ts `build.output`.
  outputDir: z
    .string()
    .max(255)
    .regex(
      /^(?!.*\.\.)[a-zA-Z0-9][a-zA-Z0-9/_.-]*$/,
      'Invalid output dir: no "..", spaces or special characters',
    )
    .nullable()
    .optional(),
  healthcheckPath: z.string().optional(),
  install: z.string().optional(),
  domain: serviceDomainSchema.nullable().optional(),
  memMax: memMaxSchema.nullable().optional(),
  cpuQuota: cpuQuotaSchema.nullable().optional(),
  limitNofile: z.number().int().min(1024).max(1048576).nullable().optional(),
  extraPath: z
    .string()
    .max(512)
    .regex(/^[\w/.:-]+$/, 'Invalid PATH entry')
    .nullable()
    .optional(),
  nodeVersion: z.string().nullable().optional(),
  pythonVersion: z.string().nullable().optional(),
};

export const createServiceSchema = z
  .object({
    name: serviceNameSchema,
    runtime: z.enum(['static', 'node', 'python']),
    role: z.enum(['web', 'worker']).optional(),
    ...servicePatchableShape,
  })
  // Coherence rules mirroring frostdeploy.json's serviceEntrySchema
  // (config/frostdeploy-config.ts): the /services API is the other way a
  // service row is born, so it must reject the same incoherent combos — a
  // static service has no process (can't be a worker), and a worker has no
  // HTTP endpoint (no healthcheck, no routable domain). Without this, a direct
  // API/script call could persist e.g. static+worker that the rest of the
  // codebase treats as impossible (review finding, rc.17).
  .superRefine((data, ctx) => {
    if (data.runtime === 'static' && data.role === 'worker') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['role'],
        message: 'static services have no process and cannot be a worker',
      });
    }
    if (data.role === 'worker' && data.healthcheckPath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['healthcheckPath'],
        message: 'worker services must not set a healthcheckPath',
      });
    }
    if (data.role === 'worker' && data.domain) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['domain'],
        message: 'worker services are not routed and must not set a domain',
      });
    }
    rejectEmptyStartCmd(data, ctx);
  });

/**
 * Пустая команда запуска у процессного сервиса (§9.1).
 *
 * Схема файла требует `run.command` для `runtime` node/python безусловно, а
 * API — нет, и это НЕ ошибка сама по себе: строка сервиса, чей репозиторий
 * объявляет `services[]`, законно живёт без своей команды — `resolveServices`
 * берёт её из файла (`entry.run.command ?? dbRow.startCmd`), файл авторитетен.
 * Поэтому требовать поле на входе нельзя: это сломало бы file-driven поток.
 *
 * А вот ЯВНО пустое значение (`null`/`''`) правильным не бывает ни в одном из
 * потоков: без файла такой сервис не стартует вовсе (`resolveKeptDbRow`
 * бросает уже на резолве, посреди деплоя), а с файлом строка всё равно ничего
 * не решает. Отказ на входе называет причину там, где владелец ещё может её
 * исправить.
 */
function rejectEmptyStartCmd(
  data: { runtime?: string; startCmd?: string | null },
  ctx: z.RefinementCtx,
) {
  if (data.runtime !== 'node' && data.runtime !== 'python') return;
  if (data.startCmd === undefined) return;
  if (data.startCmd !== null && data.startCmd.trim() !== '') return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: ['startCmd'],
    message: `a '${data.runtime}' service needs a start command — either set one here or declare run.command in frostdeploy.json`,
  });
}

/**
 * `name`/`runtime`/`role` are deliberately ABSENT (not just optional): the
 * service layer treats them as immutable and throws if a caller supplies a
 * value that differs from what's stored, but a raw HTTP PATCH body has no
 * "unchanged" baseline to diff against — so the route rejects them outright
 * with `.strict()` rather than silently accepting-and-ignoring them.
 */
export const updateServiceSchema = z.object(servicePatchableShape).strict();

/**
 * Новый порядок сервисов проекта (§9.6) — ПОЛНЫЙ список id, по одному разу
 * каждый. Частичный список означал бы, что номера неназванных строк выбирает
 * сервер, а от номеров зависит, кто держит платформенный адрес; принадлежность
 * id проекту и полнота списка проверяются в `reorderServices`, где есть БД.
 *
 * Потолок — тот же `MAX_SERVICES_PER_PROJECT`, что у создания.
 */
export const reorderServicesSchema = z
  .object({
    serviceIds: z.array(z.string().min(1)).min(1).max(10),
  })
  .strict();

export type CreateServiceInput = z.infer<typeof createServiceSchema>;
export type UpdateServiceInput = z.infer<typeof updateServiceSchema>;
export type ReorderServicesInput = z.infer<typeof reorderServicesSchema>;
