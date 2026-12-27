import {
  isBuildExposed,
  parseFrostdeployConfig,
  type EnvPreviewSource,
  type EnvPreviewVar,
  type FrostdeployConfig,
} from '@fd/shared';
import type { DbClient } from '@fd/db';
import { githubRepoReader } from './detector-service.js';
import { resolveGithubToken } from './repo-credentials.js';
// Платформенный слой считает пайплайн, и превью обязано зеркалить именно его —
// поэтому имя переменной порта берётся у самой `servicePortEnvVars`, а путь
// `shared/` — у `projectPaths`, а не у второй копии этих правил здесь.
import { servicePortEnvVars } from '../pipeline/deploy-pipeline.js';
import { projectPaths } from '../pipeline/release.js';

export type { EnvPreviewSource, EnvPreviewVar };

interface EnvPreviewInputVar {
  key: string;
  value?: string;
  isSecret: boolean;
  /** Per-variable «в сборку» opt-in from the panel (env_variables.build_exposed). */
  buildExposed?: boolean;
}

/**
 * Одна переменная платформенного слоя (§9.5).
 *
 * `value: null` — «переменная будет, значения ещё нет»: так выглядит
 * `FD_SVC_<ИМЯ>_PORT` сервиса, которому платформа не выделила порт (порт
 * выдаёт первый деплой).
 */
export interface EnvPreviewPlatformVar {
  key: string;
  value: string | null;
}

/**
 * Pure merge of the env sources into the "final environment" preview,
 * mirroring `renderServiceEnv`/`buildEnvForService`'s real precedence
 * (deploy-pipeline.ts's `serviceEnvVars`) — never inventing new semantics:
 *
 * - `shared` (project-level) vs `own` (service-level): own wins by key. A
 *   key present in both appears ONCE, with `source:'service'` and
 *   `overridesShared:true`.
 * - `fileEnv` (frostdeploy.json's `run.env`) fills in ONLY keys absent from
 *   both panel sets — same as the pipeline's file-defaults-first, panel-wins
 *   order. File-sourced vars are never secret.
 * - `platform` — САМЫЙ НИЖНИЙ слой (`platform < fileEnv < dbVars` в
 *   `serviceEnvVars`): `FD_SHARED_DIR` и `FD_SVC_<ИМЯ>_PORT`. Ключ, занятый
 *   панелью или файлом, пайплайн не пишет вовсе — здесь такая строка тоже не
 *   появляется, иначе превью показало бы переменную, которой в файле не будет.
 *   До §9.5 превью этого слоя не знало совсем и врало ровно в ту сторону, в
 *   которую врать опаснее: владелец не видел переменных, которые у сервиса
 *   есть.
 * - `buildExposed` mirrors the pipeline's own rule (`buildExposedEnv`): the
 *   per-variable «в сборку» opt-in OR the shared prefix list. File-sourced
 *   vars get the prefix check only — a repo's own frostdeploy.json must not
 *   be able to opt its keys into the build env (same refusal as
 *   buildEnvForService's fileVars). Платформенные переменные в сборку не
 *   идут по той же причине (префикс `FD_` не публичный).
 *
 * Values arrive already masked (`••••••••`) for secrets, from
 * `getProjectEnvVars` — this function never decrypts anything, just merges
 * whatever shape it's handed.
 *
 * Output is sorted by key (ascending, ordinary string comparison).
 */
export function mergeEnvPreview(input: {
  shared: EnvPreviewInputVar[];
  own: EnvPreviewInputVar[];
  fileEnv: Record<string, string>;
  platform?: EnvPreviewPlatformVar[];
}): EnvPreviewVar[] {
  const sharedKeys = new Set(input.shared.map((v) => v.key));
  const ownKeys = new Set(input.own.map((v) => v.key));

  const result: EnvPreviewVar[] = [];

  for (const v of input.shared) {
    if (ownKeys.has(v.key)) continue; // shadowed by the service's own row, added below
    result.push(toPreviewVar(v, 'project', false));
  }

  for (const v of input.own) {
    result.push(toPreviewVar(v, 'service', sharedKeys.has(v.key)));
  }

  const panelKeys = new Set([...sharedKeys, ...ownKeys]);
  for (const [key, value] of Object.entries(input.fileEnv)) {
    if (panelKeys.has(key)) continue; // panel (DB) vars always win over file defaults
    result.push({
      key,
      value,
      isSecret: false,
      source: 'frostdeploy.json',
      buildExposed: isBuildExposed(key),
      overridesShared: false,
      pending: false,
    });
  }

  // Ровно тот же фильтр, что у `serviceEnvVars`: занят ключ панелью ИЛИ
  // файлом — платформенная строка не пишется.
  const taken = new Set([...panelKeys, ...Object.keys(input.fileEnv)]);
  for (const { key, value } of input.platform ?? []) {
    if (taken.has(key)) continue;
    result.push({
      key,
      value: value ?? '',
      isSecret: false,
      source: 'platform',
      buildExposed: isBuildExposed(key),
      overridesShared: false,
      pending: value === null,
    });
  }

  result.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return result;
}

function toPreviewVar(
  v: EnvPreviewInputVar,
  source: EnvPreviewSource,
  overridesShared: boolean,
): EnvPreviewVar {
  return {
    key: v.key,
    value: v.value ?? '',
    isSecret: v.isSecret,
    source,
    buildExposed: v.buildExposed === true || isBuildExposed(v.key),
    overridesShared,
    pending: false,
  };
}

/**
 * Платформенный слой окружения глазами превью (§9.5 + §8.7).
 *
 * Зеркалит `platformEnvVars` пайплайна — и ЗОВЁТ его же для имён портов,
 * чтобы правило «имя в верхнем регистре, дефисы в подчёркивания» не могло
 * разъехаться между тем, что показано, и тем, что записано в файл. Две
 * переменные:
 *
 * - `FD_SHARED_DIR` — путь к `shared/` проекта; известен всегда, ещё до
 *   первого деплоя (он выводится из `baseDir`, а не создаётся деплоем);
 * - `FD_SVC_<ИМЯ>_PORT` — порты сервисов проекта, но ТОЛЬКО в мультисервисном
 *   режиме: у одиночного проекта соседей нет, и пайплайн этих строк не пишет.
 *   Сервис, которому порт положен, но ещё не выделен (первый деплой не
 *   состоялся), попадает в список БЕЗ значения (`value: null`) — см.
 *   `EnvPreviewVar.pending`. Сервис, которому порт не положен вовсе (воркер,
 *   static), не попадает никуда: пустое значение читалось бы как «порт есть,
 *   просто не знаю какой».
 */
export function platformEnvPreviewVars(input: {
  baseDir: string;
  services: ReadonlyArray<{
    name: string;
    port: number | null;
    runtime: 'static' | 'node' | 'python';
    role: 'web' | 'worker';
  }>;
  multiservice: boolean;
}): EnvPreviewPlatformVar[] {
  const out: EnvPreviewPlatformVar[] = [
    { key: FD_SHARED_DIR_KEY, value: projectPaths(input.baseDir).shared },
  ];
  if (!input.multiservice) return out;

  for (const svc of input.services) {
    // Ровно условие аллокации порта в пайплайне: процессный web-сервис.
    const willHavePort = svc.runtime !== 'static' && svc.role === 'web';
    if (svc.port === null && !willHavePort) continue;
    // Имя переменной берётся у САМОЙ функции пайплайна (порт-заглушка нужен
    // только чтобы она вернула ключ) — вторая копия правила именования жила бы
    // ровно до первой правки одной из них.
    const key = Object.keys(servicePortEnvVars([{ name: svc.name, port: 0 }]))[0];
    if (!key) continue;
    out.push({ key, value: svc.port === null ? null : String(svc.port) });
  }
  return out;
}

/** Ключ переменной с путём к переживающему релизы каталогу проекта (инвариант 20). */
const FD_SHARED_DIR_KEY = 'FD_SHARED_DIR';

export interface FrostdeployFileEnvResult {
  fileEnv: Record<string, string>;
  available: boolean;
  warning: string | null;
  /**
   * Discriminates *why* `available` is false, without the caller having to
   * string-match a Russian message: `'absent'` when the file simply doesn't
   * exist in the repo (the ordinary case for a project with no
   * frostdeploy.json at all), `'unreadable'` for every other failure (bad
   * JSON, a GitHub API error, a network error), `null` when `available` is
   * true.
   */
  reason: 'absent' | 'unreadable' | null;
  /**
   * Файл объявляет `services[]` — то есть деплой пойдёт мультисервисной
   * веткой, даже если строка сервиса в БД одна. От этого зависит, пишет ли
   * пайплайн `FD_SVC_<ИМЯ>_PORT` (инвариант 18). `false`, когда файла нет или
   * он не прочитался: без файла топологию задаёт БД.
   */
  multiservice: boolean;
}

/** Identifies which service (if any) the preview is being computed for —
 * enough for `fileEnvForService` to mirror `resolveServices`' own-vs-primary
 * distinction without re-deriving it. */
export interface FileEnvServiceContext {
  name: string;
  /** True iff this is `dbServices[0]` in the pipeline's own ordering
   * (`listServices`/deploy-pipeline.ts: `orderBy(...serviceResolveOrder)` —
   * `sort_order`, затем `created_at`, `rowid`; `sort_order` это позиция
   * сервиса в `services[]` файла, инвариант 19 карты docs/map/pipeline.md)
   * — the row `resolveServices` hands top-level file fields to when the file
   * declares no `services[]`.
   *
   * Осторожно: это ПЕРВАЯ строка в порядке разрешения, а не primary в смысле
   * `pickPrimaryOf` (первый `web`/`static`). Здесь нужна именно первая —
   * top-level поля файла `resolveServices` отдаёт `dbServices[0]`, кем бы тот
   * ни был, хоть воркером. Имя поля историческое; менять его — отдельная
   * правка вместе с вызывающими. */
  isPrimary: boolean;
}

/**
 * Best-effort read of a project's `run.env` defaults from frostdeploy.json,
 * for the preview endpoint only — NEVER throws. Every failure mode (no PAT
 * on a private repo, the file 404ing, malformed JSON, a network error, a
 * request timeout) collapses to `{ fileEnv: {}, available: false, warning,
 * reason }` so the route can still answer 200 with the panel-side data.
 * `available` means "we successfully read and parsed the file", not "it
 * declared env vars for this service" — a file with no matching entry is
 * still `available: true` with an empty `fileEnv`.
 *
 * `service` identifies which part of the file to read from and whether it's
 * the project's primary service, mirroring how the deploy pipeline resolves
 * it (frostdeploy-config.ts's `resolveServices`) — see `fileEnvForService`.
 * Pass `null` for a project-level (no serviceId) lookup — there's no single
 * service to attribute file env to, so `fileEnv` is always empty.
 */
export async function readFrostdeployFileEnv(
  db: DbClient,
  project: { repoUrl: string; branch: string },
  service: FileEnvServiceContext | null,
): Promise<FrostdeployFileEnvResult> {
  try {
    // QA F-7: one credential entry point for every GitHub call — reading
    // frostdeploy.json used to go PAT-only, so «Итоговое окружение» claimed the
    // file was unreadable on an install that authenticates via the GitHub App.
    const token = await resolveGithubToken(db, project.repoUrl);
    const reader = githubRepoReader(project.repoUrl, project.branch, token);
    const raw = await reader.read('frostdeploy.json');
    if (raw === null) {
      return {
        fileEnv: {},
        available: false,
        warning: 'frostdeploy.json не найден в репозитории',
        reason: 'absent',
        multiservice: false,
      };
    }

    let config: FrostdeployConfig;
    try {
      config = parseFrostdeployConfig(raw);
    } catch (err) {
      return {
        fileEnv: {},
        available: false,
        warning: `frostdeploy.json повреждён: ${err instanceof Error ? err.message : String(err)}`,
        reason: 'unreadable',
        multiservice: false,
      };
    }

    return {
      fileEnv: fileEnvForService(config, service),
      available: true,
      warning: null,
      reason: null,
      multiservice: config.services !== undefined,
    };
  } catch (err) {
    return {
      fileEnv: {},
      available: false,
      warning:
        err instanceof Error ? err.message : 'Не удалось прочитать frostdeploy.json из репозитория',
      reason: 'unreadable',
      multiservice: false,
    };
  }
}

/**
 * Mirrors `resolveServices` (frostdeploy-config.ts:575-673) EXACTLY — the
 * preview must never claim a `run.env` value the deploy pipeline will not
 * actually produce for that service:
 *
 * - File declares `services[]` (multi, file-driven): matched by service
 *   NAME, same as the pipeline's `dbByName`-keyed merge. A name with no
 *   matching entry gets `{}` — same as a db row the file omits.
 * - File does NOT declare `services[]`: the pipeline's `resolveServices`
 *   hands the top-level `run.env` to `dbServices[0]` alone (the "primary"
 *   row, via `resolveDeployConfig`); every other db row goes through
 *   `resolveKeptDbRow`, which hardcodes `fileEnv: {}` (frostdeploy-config.ts
 *   ~492-526, ~582-616). So here: `service.isPrimary` gets the top-level
 *   `run.env`, every other service (and the no-service/project-level case)
 *   gets `{}`.
 */
export function fileEnvForService(
  config: FrostdeployConfig,
  service: FileEnvServiceContext | null,
): Record<string, string> {
  if (!config.services) {
    if (!service?.isPrimary) return {};
    return config.run?.env ?? {};
  }
  if (!service) return {};
  const entry = config.services.find((s) => s.name === service.name);
  return entry?.run?.env ?? {};
}
