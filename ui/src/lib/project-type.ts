import { FRAMEWORKS } from '@fd/shared';
import type { DetectResult, Framework, ServiceRole, ServiceRuntime } from '@fd/shared';

/**
 * What a project actually IS, as the new-project wizard needs to know it
 * (QA F-13): a language/process runtime plus whether it serves traffic.
 *
 * The wizard used to derive everything from `framework`, which cannot express
 * either — `FRAMEWORKS` has no python entry and no generic "plain node
 * process" entry, so a background worker and a python bot both landed on the
 * 'static' placeholder. That is how a repo whose `frostdeploy.json` said
 * `runtime:'node', role:'worker'` was announced as «Static site», offered a
 * domain `serviceEntrySchema` forbids it, and created with `kind:'static'`
 * pointing Caddy at a `dist/` no worker will ever produce.
 */
export interface ProjectType {
  runtime: ServiceRuntime;
  role: ServiceRole;
}

/**
 * Static sites (a framework whose default start command is null) have no
 * long-running process, so a start command and an app port are meaningless for
 * them (AUDIT T3.4). A framework we don't recognise defaults to node.
 *
 * Kept as the fallback path only: it answers "static or not" and nothing else,
 * which is exactly the blind spot F-13 was about. Prefer `resolveProjectType`.
 */
export function isStaticFramework(framework: string | null): boolean {
  if (!framework) return false;
  const fw = FRAMEWORKS[framework as Framework];
  return fw ? fw.startCmd === null : false;
}

/** The subset of the wizard's form state a project's type depends on. */
export interface ProjectTypeFormSnapshot {
  framework: string | null;
  /** From `DetectResult.runtime` (or the framework picker); null = unknown. */
  runtime: ServiceRuntime | null;
  role: ServiceRole | null;
}

/**
 * The type the wizard should act on. `runtime`/`role` win when known; when
 * they aren't (nothing detected yet, or a server too old to send them) this
 * degrades to exactly the pre-F-13 framework-derived behaviour rather than
 * inventing something.
 */
export function resolveProjectType(form: ProjectTypeFormSnapshot): ProjectType {
  const runtime: ServiceRuntime =
    form.runtime ?? (isStaticFramework(form.framework) ? 'static' : 'node');
  // A static project has no process, so there is nothing for a worker to be —
  // and `createProjectSchema` rejects that pair outright. Normalise here so
  // the combination can't be assembled anywhere downstream.
  const role: ServiceRole = runtime === 'static' ? 'web' : (form.role ?? 'web');
  return { runtime, role };
}

/**
 * The type to seed the form with after a detect round.
 *
 * `/detect` (DetectResult) is primary — it is the only one of the two that
 * reads `frostdeploy.json`. The single-service repo scan from
 * `/detect-services` fills in only what `/detect` had no evidence for
 * (`sources.runtime === 'fallback'`): the scan walks subdirectories, so it
 * still sees a python worker living in `bot/` that an unscoped `/detect`
 * legitimately missed.
 *
 * Returns null when neither answered — the form keeps `runtime: null` and the
 * framework fallback in `resolveProjectType` stays in charge.
 */
export function seedProjectType(
  detected: DetectResult | null,
  singleService: { runtime: ServiceRuntime; role: ServiceRole } | null,
): ProjectType | null {
  // Optional-chained on purpose (Finding I-2): the panel ships as an archive
  // and can outrun the server, whose older /detect response has no runtime.
  const detectedType = detected?.runtime
    ? { runtime: detected.runtime, role: detected.role ?? 'web' }
    : null;
  if (detectedType && detected?.sources?.runtime !== 'fallback') return detectedType;
  if (singleService) return { runtime: singleService.runtime, role: singleService.role };
  return detectedType;
}

/** Long-running process → it has a start command (and, if web, a port). */
export function hasProcess(type: ProjectType): boolean {
  return type.runtime !== 'static';
}

/**
 * Whether the project gets an address at all: a port, the platform hostname,
 * a custom domain. A worker gets none of the three — `serviceEntrySchema`
 * forbids `domain` on `role: 'worker'`, so offering one in the wizard would be
 * offering something the API refuses.
 */
export function servesWeb(type: ProjectType): boolean {
  return type.role !== 'worker';
}

/**
 * Whether the framework picker means anything for this type. It doesn't for
 * python (no python entry exists in FRAMEWORKS) and it doesn't for a worker
 * (every non-'static' entry is a web framework) — in both cases the picker
 * would be showing the 'static' placeholder as if it were a finding.
 */
export function frameworkApplies(type: ProjectType): boolean {
  return type.runtime !== 'python' && type.role !== 'worker';
}

export function projectTypeLabel(type: ProjectType): string {
  if (type.role === 'worker') {
    return type.runtime === 'python' ? 'Фоновый процесс (Python)' : 'Фоновый процесс (Node)';
  }
  if (type.runtime === 'python') return 'Python-приложение';
  if (type.runtime === 'node') return 'Node-приложение';
  return 'Статический сайт';
}

export function projectTypeHint(type: ProjectType): string {
  if (type.role === 'worker') {
    return 'Фоновый процесс: ни порта, ни адреса — домен такому проекту не выдаётся.';
  }
  if (type.runtime === 'static') {
    return 'Файлы отдаёт Caddy: процесса и порта нет.';
  }
  return 'Долгоживущий процесс: панель сама выделит порт и поднимет systemd-юнит.';
}

/**
 * Provenance chip for the type row, in the same vocabulary
 * `ui/src/lib/detect-provenance.ts` uses for every other detected field
 * ('file' → «из frostdeploy.json», 'auto' → «Определено автоматически»).
 * A 'fallback' runtime is a guess and is never badged as a finding; a type the
 * owner has since changed (by picking a framework) loses its badge too.
 */
export function projectTypeBadge(
  detected: DetectResult | null,
  form: ProjectTypeFormSnapshot,
): 'file' | 'auto' | null {
  const source = detected?.sources?.runtime;
  if (!detected?.runtime || !source) return null;
  const current = resolveProjectType(form);
  const detectedType = resolveProjectType({
    framework: null,
    runtime: detected.runtime,
    role: detected.role ?? 'web',
  });
  if (current.runtime !== detectedType.runtime || current.role !== detectedType.role) return null;
  if (source === 'frostdeploy.json') return 'file';
  if (source === 'detected') return 'auto';
  return null;
}

/* ------------------------------------------------------------------ *
 * Ручная смена типа в мастере (ROADMAP §8.11а)
 * ------------------------------------------------------------------ */

/**
 * Языковые рантаймы в порядке показа в селекте мастера.
 *
 * До §8.11а единственным переключателем типа был выбор фреймворка, а он умеет
 * ровно две вещи — `web-node` и `static`. То есть соврал `frostdeploy.json`
 * (или его нет вовсе, а репозиторий — python-бот без единого маркера) —
 * поправить тип ДО создания проекта нечем: строка сама исправляется только на
 * первом деплое, когда `resolveDeployConfig` перечитает файл. Проект при этом
 * уже заведён с чужим `kind`, а Caddy указан на `dist/`, которого не будет.
 */
export const PROJECT_RUNTIME_OPTIONS: ReadonlyArray<{
  value: ServiceRuntime;
  label: string;
}> = [
  { value: 'static', label: 'Статика' },
  { value: 'node', label: 'Node' },
  { value: 'python', label: 'Python' },
];

/**
 * Можно ли этому рантайму быть фоновым процессом.
 *
 * У статики процесса нет вовсе, и `createProjectSchema` пару
 * `runtime:'static' + role:'worker'` отвергает — тумблер для неё не показываем,
 * а не показываем выключенным: выключенный тумблер обещает, что его можно
 * включить.
 */
export function workerToggleApplies(runtime: ServiceRuntime): boolean {
  return runtime !== 'static';
}

/**
 * Патч формы при РУЧНОЙ смене рантайма.
 *
 * Три правила, и все три — про то, чтобы форма не осталась с полями от
 * прежнего типа:
 * - роль нормализуется теми же правилами, что в `resolveProjectType`: у
 *   статики роли, кроме `web`, не бывает;
 * - `framework` сбрасывается, когда для нового типа он ничего не значит
 *   (python, воркер) — иначе `projectTypePayload` отправил бы `astro` вместе
 *   с `runtime:'python'`, а мастер продолжил бы рисовать чужой значок;
 * - у статики нет команды запуска (`hasProcess`), и её остаток не должен
 *   уехать в `createProject` — поле просто не показано, а значение бы поехало.
 */
export function projectTypeRuntimePatch(
  form: ProjectTypeFormSnapshot,
  runtime: ServiceRuntime,
): Pick<ProjectTypeFormSnapshot, 'runtime' | 'role' | 'framework'> & { startCmd?: string } {
  const role: ServiceRole = runtime === 'static' ? 'web' : (form.role ?? 'web');
  const type: ProjectType = { runtime, role };
  const framework = frameworkApplies(type) ? form.framework : null;
  return {
    runtime,
    role,
    framework,
    ...(hasProcess(type) ? {} : { startCmd: '' }),
  };
}

/**
 * Патч формы при переключении тумблера «фоновый процесс».
 *
 * Воркеру фреймворк не значит ничего (каждая запись `FRAMEWORKS` — web), и
 * оставленный `astro` рядом с `role:'worker'` заставил бы мастер показывать
 * значок фреймворка тому, у кого нет ни порта, ни адреса.
 */
export function projectTypeRolePatch(
  form: ProjectTypeFormSnapshot,
  isWorker: boolean,
): Pick<ProjectTypeFormSnapshot, 'runtime' | 'role' | 'framework'> {
  const runtime: ServiceRuntime = form.runtime ?? resolveProjectType(form).runtime;
  const role: ServiceRole = isWorker && workerToggleApplies(runtime) ? 'worker' : 'web';
  const type: ProjectType = { runtime, role };
  return { runtime, role, framework: frameworkApplies(type) ? form.framework : null };
}

/** The type half of the `createProject` body (`packages/shared` validators/project.ts). */
export interface ProjectTypePayload {
  runtime?: ServiceRuntime;
  role?: ServiceRole;
  framework?: Framework;
  kind?: 'static' | 'node';
}

/**
 * The runtime/role/framework/kind fields the wizard submits.
 *
 * - nothing known at all → nothing sent: the server's own defaults stay in
 *   charge, exactly as before F-13;
 * - only a framework known (older server, or the owner picked one by hand) →
 *   framework + derived kind, byte-for-byte the old payload;
 * - a real type known → `runtime` (which `createProject` derives `kind` from,
 *   so a python/worker project can never be filed as `kind:'static'`) plus
 *   `role`, and the framework only when it still means something.
 */
export function projectTypePayload(form: ProjectTypeFormSnapshot): ProjectTypePayload {
  if (form.runtime === null) {
    if (!form.framework) return {};
    return {
      framework: form.framework as Framework,
      kind: isStaticFramework(form.framework) ? 'static' : 'node',
    };
  }

  const type = resolveProjectType(form);
  const payload: ProjectTypePayload = { runtime: type.runtime };
  // `createProjectSchema` refuses role 'worker' with runtime 'static'; a
  // static project's role is never anything but 'web', so say nothing.
  if (type.runtime !== 'static') payload.role = type.role;
  if (frameworkApplies(type) && form.framework) {
    payload.framework = form.framework as Framework;
    payload.kind = type.runtime === 'static' ? 'static' : 'node';
  }
  return payload;
}
