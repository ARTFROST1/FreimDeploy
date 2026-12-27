import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { and, eq } from 'drizzle-orm';
import {
  backupRuns as backupRunsTable,
  jobs as jobsTable,
  projects,
  restoreRuns,
  servers,
} from '@fd/db';
import type { DbClient } from '@fd/db';
import { validateSqliteFile } from '@fd/db';
import type { RestoreDryRunPlan, RestoreStage } from '@fd/shared';
import type { Executor } from '../lib/executor/types.js';
import { LocalExecutor } from '../lib/executor/local.js';
import {
  getExecutor,
  rsyncPush,
  getSshTarget,
  shellQuote,
  type PrivateKeyResolver,
  type SshTarget,
} from '../lib/executor/index.js';
import { redactValues } from '../lib/executor/spawn.js';
import {
  resticBin,
  resolveResticEnv,
  parseResticSnapshotsJson,
  panelScratchRoot,
  instanceFromTags,
  instanceTag,
} from './backup-restic-env.js';
import { findSqliteFiles } from './backup-drill.js';
import { runPreRestoreSnapshot } from './backup-deploy-lock.js';

/**
 * Granular restore from a restic snapshot (stage 7b —
 * docs/superpowers/plans/2026-08-16-backups-stage7b-restore.md; spec §13.1).
 *
 * The panel does the restic work ITSELF (same plumbing as runDrill/runPrune:
 * full S3 credentials + repo password already in `settings`, LocalExecutor on
 * the panel host) into its own scratch, overlays the snapshot's staged
 * database copies over the file tree (the agent's authoritative `VACUUM INTO`
 * copies live under /var/lib/frostdeploy-backup/staging/<x>/db/<rel> in the
 * snapshot, while the live .db files were excluded — scripts/fd-backup,
 * gather_sites), validates every SQLite file, uploads the result to
 * ~<ssh-user>/.fd-restore/<uuid>/ on the TARGET server, and asks the
 * fd-restore-apply root helper to copy it into <root>/<slug>/shared/ with
 * ownership. Credentials never leave the panel; a direct
 * `restic restore --target /` never happens (spec §13.1).
 */

// ── Snapshot path layout (mirrors scripts/fd-backup) ──────────────────────

/** The agent's fixed state dir on every host — scripts/fd-backup's STATE_DIR. */
export const AGENT_STATE_DIR = '/var/lib/frostdeploy-backup';

/** Where the panel stages its own scratch (same root + env override as backup-drill). */
const scratchRootDir = panelScratchRoot;

const SCRATCH_PREFIX = 'restore-';

/** Remote (and local) staging dir name under the ssh user's home — the one
 *  root fd-restore-apply accepts staged trees from. */
export const REMOTE_STAGING_DIRNAME = '.fd-restore';

export const RESTORE_APPLY_HELPER = '/usr/local/lib/frostdeploy/fd-restore-apply';

/**
 * Домашний каталог того, кто грузит staged-дерево — из passwd, НЕ из `$HOME`
 * (BKP-F15, живой прогон 2026-08-17).
 *
 * `fd-restore-apply` пускает `--from` только из `~<SUDO_USER>/.fd-restore`, а
 * дом он берёт из passwd — единственного источника, которым вызывающий не
 * управляет; так и должно быть, это граница привилегий, а `$HOME` задаётся
 * переменной окружения. Панель же спрашивала как раз `$HOME`, и на хосте самой
 * панели они расходятся: юнит ставит `Environment=HOME=/var/lib/frostdeploy`, а
 * в passwd у пользователя `frostdeploy` записан `/opt/frostdeploy`. Итог —
 * дерево уезжало в /var/lib/..., а хелпер отказывался словами «refusing --from
 * outside the staging root /opt/frostdeploy/.fd-restore».
 *
 * Гранулярное восстановление на хосте панели поэтому не работало ни разу. На
 * удалённом сервере совпадало случайно: там `$HOME` ssh-сессии равен passwd.
 *
 * Чинится ТОЛЬКО на стороне панели: научить хелпер доверять `$HOME` — значит
 * отдать выбор корня тому, кого он проверяет.
 */
export const CALLER_HOME_CMD = 'getent passwd "$(id -un)" | cut -d: -f6';

/** Sweeps orphaned `restore-*` scratch dirs (crash debris) — same discipline
 *  as backup-drill's sweepOrphanedScratch, distinct prefix so neither module
 *  ever touches the other's live scratch. */
export function sweepOrphanedRestoreScratch(root: string): void {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith(SCRATCH_PREFIX)) continue;
    try {
      rmSync(join(root, entry), { recursive: true, force: true });
    } catch (err) {
      console.warn(
        `[backup-restore] failed to sweep orphaned scratch ${entry}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

// ── Input ─────────────────────────────────────────────────────────────────

export interface RestoreTarget {
  /** Whose repository/snapshot to read. */
  sourceServerId: string;
  /** Where to apply — may equal sourceServerId (the usual case). */
  targetServerId: string;
  projectSlug: string;
  /** Relative path INSIDE shared/, or undefined for the whole shared/. */
  subpath?: string;
  snapshotId: string;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Throws on malformed input — the routes validate too; this is the last line. */
export function assertValidTarget(t: RestoreTarget): void {
  if (!SLUG_RE.test(t.projectSlug)) {
    throw new Error(`invalid project slug: ${t.projectSlug}`);
  }
  // First character MUST be alphanumeric: a value like `--target` would
  // otherwise be parsed by restic as a FLAG, not a positional snapshot id
  // (argv flag smuggling). Real ids are hex; 'latest' also fits.
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(t.snapshotId)) {
    throw new Error(`invalid snapshot id`);
  }
  if (t.subpath !== undefined) {
    if (
      t.subpath === '' ||
      t.subpath.startsWith('/') ||
      t.subpath.includes('\\') ||
      t.subpath.includes('\n') ||
      t.subpath.split('/').some((c) => c === '' || c === '.' || c === '..')
    ) {
      throw new Error(`invalid subpath: ${t.subpath}`);
    }
  }
}

// ── Pure helpers ──────────────────────────────────────────────────────────

/** The live path of the project subtree inside the snapshot. */
export function liveIncludePath(sitesRoot: string, t: RestoreTarget): string {
  const base = `${sitesRoot.replace(/\/$/, '')}/${t.projectSlug}/shared`;
  return t.subpath ? `${base}/${t.subpath}` : base;
}

/**
 * restic `--include` arguments for one restore: the live subtree plus the
 * snapshot's staged database copies for the same subtree. The staging dir
 * has a random suffix (staging/<instance>.XXXXXX), hence the single `*`
 * component — restic's include patterns do not cross `/` on `*`.
 */
export function buildIncludeArgs(sitesRoot: string, t: RestoreTarget): string[] {
  const stagedBase = `${AGENT_STATE_DIR}/staging/*/db/${t.projectSlug}/shared`;
  const staged = t.subpath ? `${stagedBase}/${t.subpath}` : stagedBase;
  return ['--include', liveIncludePath(sitesRoot, t), '--include', staged];
}

export interface ResticLsEntry {
  path: string;
  type: string;
  size?: number;
}

/** Parses `restic ls --json` NDJSON output into file entries. Tolerant of
 *  the leading snapshot-description line and any non-JSON noise. */
export function parseResticLsJson(stdout: string): ResticLsEntry[] {
  const out: ResticLsEntry[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const obj = JSON.parse(trimmed) as { path?: string; type?: string; size?: number };
      if (typeof obj.path === 'string' && typeof obj.type === 'string') {
        out.push({ path: obj.path, type: obj.type, size: obj.size });
      }
    } catch {
      // ignore non-JSON lines (progress noise)
    }
  }
  return out;
}

/**
 * Computes what a restore WOULD write, from the snapshot listing alone — no
 * data moves. Staged DB copies take priority over the live file at the same
 * final path (exactly what overlayStagedDbs does during the real restore),
 * so a database is never double-counted.
 *
 * `existing` holds paths RELATIVE to the project's shared/ on the TARGET
 * server. It is built from a `find` run as the unprivileged ssh user, which
 * may be unable to see some files — an invisible file counts as "created"
 * rather than "overwritten". The dry-run is an estimate, not a contract.
 */
export function planFromListing(
  entries: ResticLsEntry[],
  existing: Set<string>,
  sitesRoot: string,
  t: RestoreTarget,
  /** §6.17: список `existing` собран непривилегированно — см. поле плана. */
  overwrittenIsLowerBound = false,
): RestoreDryRunPlan {
  const root = sitesRoot.replace(/\/$/, '');
  const liveBase = `${root}/${t.projectSlug}/shared/`;
  const stagedMarker = `/db/${t.projectSlug}/shared/`;
  const wantPrefix = t.subpath ? `${t.subpath}/` : '';

  // rel path inside shared/ → { size, staged }
  const files = new Map<string, { size: number; staged: boolean }>();
  // §6.17: симлинки в снимке. Их не «забыли посчитать» — на них хелпер
  // ОТКАЗЫВАЕТ целиком (`staged tree contains a symlink or special file —
  // refusing entirely`), потому что копировать ссылку от root'а значит потом
  // пойти по ней. План же фильтровал `type !== 'file'` и молчал о них, то
  // есть обещал успех ровно там, где восстановление откажется, — и владелец
  // узнавал причину только из провалившегося прогона.
  const symlinks: string[] = [];
  let symlinkCount = 0;

  /** Относительный путь внутри shared/ или null, если запись не наша. */
  const relOf = (entry: ResticLsEntry): { rel: string; staged: boolean } | null => {
    let rel: string | null = null;
    let staged = false;
    if (entry.path.startsWith(liveBase)) {
      rel = entry.path.slice(liveBase.length);
    } else if (entry.path.startsWith(`${AGENT_STATE_DIR}/staging/`)) {
      const idx = entry.path.indexOf(stagedMarker);
      if (idx !== -1) {
        rel = entry.path.slice(idx + stagedMarker.length);
        staged = true;
      }
    }
    if (rel === null || rel === '') return null;
    if (wantPrefix && !(rel === t.subpath || rel.startsWith(wantPrefix))) return null;
    return { rel, staged };
  };

  const seenSymlink = new Set<string>();
  for (const entry of entries) {
    const hit = relOf(entry);
    if (hit === null) continue;
    if (entry.type === 'symlink') {
      // Staged-копия и живой файл по одному пути — одна запись, не две.
      if (seenSymlink.has(hit.rel)) continue;
      seenSymlink.add(hit.rel);
      symlinkCount += 1;
      if (symlinks.length < 10) symlinks.push(hit.rel);
      continue;
    }
    if (entry.type !== 'file') continue;
    const prev = files.get(hit.rel);
    if (prev?.staged && !hit.staged) continue; // staged copy is authoritative
    files.set(hit.rel, { size: entry.size ?? 0, staged: hit.staged });
  }
  symlinks.sort();

  let bytes = 0;
  let created = 0;
  let overwritten = 0;
  let envFileCount = 0;
  const examples: string[] = [];
  const envFiles: string[] = [];
  for (const [rel, info] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    bytes += info.size;
    if (existing.has(rel)) overwritten += 1;
    else created += 1;
    if (examples.length < 10) examples.push(rel);
    if (isEnvFile(rel)) {
      envFileCount += 1;
      if (envFiles.length < 10) envFiles.push(rel);
    }
  }

  return {
    files: files.size,
    bytes,
    created,
    overwritten,
    examples,
    envFiles,
    envFileCount,
    overwrittenIsLowerBound,
    symlinks,
    symlinkCount,
  };
}

/**
 * Env-файл ли это (§6.17). Отдельная функция, а не регэксп по месту, потому
 * что вопрос «что тут секрет» — продуктовый, и у него ровно две формы, которые
 * заводит сам продукт:
 *   * `shared/env/<сервис>.env` — то, что пишет пайплайн (`deploy-pipeline.ts`);
 *   * любой `*.env` и голый `.env` глубже — то, что кладёт в дерево владелец
 *     руками или чужой инструмент.
 * `photo.env.jpg` под правило не попадает намеренно: расширение — последнее.
 */
export function isEnvFile(rel: string): boolean {
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  return base === '.env' || base.endsWith('.env');
}

/**
 * After `restic restore --target <scratch>`, merges the snapshot's staged
 * database copies over the restored live tree and returns the path of the
 * project's `shared/` directory inside the scratch (or null when the
 * snapshot contained nothing for this project).
 *
 * Layout inside scratch (absolute snapshot paths reproduced under it):
 *   <scratch>/<sitesRoot>/<slug>/shared/...             — live files
 *   <scratch>/var/lib/frostdeploy-backup/staging/<x>/db/<slug>/shared/...
 *                                                        — staged DB copies
 */
export function overlayStagedDbs(scratch: string, sitesRoot: string, slug: string): string | null {
  const root = sitesRoot.replace(/^\//, '').replace(/\/$/, '');
  const liveShared = join(scratch, root, slug, 'shared');

  const stagingParent = join(scratch, AGENT_STATE_DIR.replace(/^\//, ''), 'staging');
  if (existsSync(stagingParent)) {
    for (const entry of readdirSync(stagingParent)) {
      const stagedProject = join(stagingParent, entry, 'db', slug, 'shared');
      if (!existsSync(stagedProject)) continue;
      // Copy staged files OVER the live tree — the staged copy is the
      // consistent one (the live file was excluded from the snapshot unless
      // the immutable-fallback kept it, in which case staged still wins).
      cpSync(stagedProject, liveShared, { recursive: true, force: true });
      // ─── Сайдкары ПРОИГРАВШЕГО живого файла обязаны умереть с ним ───────
      //
      // Аудит восстановления 2026-08-17. Если живой файл базы попал в снимок
      // (immutable/failed-ветки агента), рядом с ним могли приехать его
      // -wal/-shm/-journal. Staged-копия сделана `VACUUM INTO` — у неё ДРУГАЯ
      // раскладка страниц, и чужой журнал рядом с ней это не мусор, а бомба:
      // SQLite при первом открытии «доиграет»/откатит его поверх копии —
      // durable-порча или молчаливый откат данных. Журнал имеет смысл только
      // в паре со СВОИМ файлом; побеждает staged — сайдкары уходят.
      for (const staged of walkFiles(stagedProject)) {
        const rel = relative(stagedProject, staged);
        for (const suffix of ['-wal', '-shm', '-journal']) {
          rmSync(join(liveShared, rel + suffix), { force: true });
        }
      }
    }
  }

  return existsSync(liveShared) ? liveShared : null;
}

/** Плоский список файлов под dir (рекурсивно); отсутствующий dir — пусто. */
function walkFiles(dir: string): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(cur, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) out.push(p);
    }
  }
  return out;
}

// ── Snapshot listing (stage 7b, task 5 — GET /servers/:id/snapshots) ──────

const SNAPSHOTS_TIMEOUT_MS = 2 * 60_000;

export interface ListSnapshotsDeps {
  db: DbClient;
  localExecutor?: Executor;
  resticEnvOverride?: Record<string, string>;
}

/**
 * Lists a server's repository snapshots (newest LAST, restic's own default
 * order) joined with the panel's `backup_runs.predeploy` flag — the agent
 * reports its snapshot id into backup_runs (backup-orchestrator.ts), so a
 * predeploy run's snapshot can be badged without restic knowing anything
 * about predeploy (the stage-5 named decision).
 */
export async function listServerSnapshots(
  deps: ListSnapshotsDeps,
  serverId: string,
): Promise<import('@fd/shared').SnapshotInfo[]> {
  const local = deps.localExecutor ?? new LocalExecutor();
  const resolved = resolveResticEnv(deps.db, serverId, deps.resticEnvOverride);
  if (!resolved.ok) throw new Error(resolved.reason);

  const result = await local.exec(resticBin(), ['snapshots', '--json', '--no-lock'], {
    env: resolved.env,
    cleanEnv: true,
    timeout: SNAPSHOTS_TIMEOUT_MS,
    allowNonZero: true,
  });
  if (result.exitCode !== 0) {
    const redact = redactValues(Object.values(resolved.env));
    throw new Error(
      redact(
        `restic snapshots exited ${result.exitCode}: ${result.stderr || result.stdout}`.trim(),
      ),
    );
  }
  const entries = parseResticSnapshotsJson(result.stdout);

  const predeployIds = new Set(
    deps.db
      .select({ snapshotId: backupRunsTable.snapshotId })
      .from(backupRunsTable)
      .where(and(eq(backupRunsTable.serverId, serverId), eq(backupRunsTable.predeploy, true)))
      .all()
      .map((r) => r.snapshotId)
      .filter((id): id is string => Boolean(id)),
  );

  return entries
    .filter((e): e is typeof e & { id: string } => Boolean(e.id ?? e.short_id))
    .map((e) => {
      const id = e.id ?? e.short_id!;
      const shortId = e.short_id ?? id.slice(0, 8);
      return {
        id,
        shortId,
        time: e.time ?? '',
        predeploy: predeployIds.has(id) || predeployIds.has(shortId),
        // Слой — из тега агента. Снимок без опознаваемого тега отдаём как
        // null, а не угадываем: интерфейс покажет «слой неизвестен», и это
        // честнее, чем подписать его наугад (BKP-F14).
        instance: instanceFromTags(e.tags),
      };
    });
}

// ── Dry-run ───────────────────────────────────────────────────────────────

const LS_TIMEOUT_MS = 5 * 60_000;
const FIND_TIMEOUT_MS = 60_000;

export interface RestoreDeps {
  db: DbClient;
  resolvePrivateKey: PrivateKeyResolver;
  /** Panel-local executor for restic (injectable for tests). */
  localExecutor?: Executor;
  /** Executor for the TARGET server (injectable for tests; default getExecutor). */
  targetExecutorFor?: (serverId: string) => Promise<Executor>;
  /** rsync transport (injectable for tests; default rsyncPush). */
  rsync?: (ssh: SshTarget, localDir: string, remoteDir: string) => Promise<void>;
  now?: () => Date;
  /** TEST-ONLY escape hatch — see backup-restic-env.ts. */
  resticEnvOverride?: Record<string, string>;
  /** Sites root as known to the panel (default FD_BASE_DIR or /srv/frostdeploy). */
  sitesRoot?: string;
  /** Сколько ждать освобождения слота single-flight (§6.17); тест сокращает. */
  slotWaitMs?: number;
  /**
   * Внеочередной снимок живых данных перед перезаписью (§6.10). Инъекция —
   * для тестов; по умолчанию `runPreRestoreSnapshot`, который на сервере без
   * настроенных бэкапов и так тихий no-op.
   */
  preRestoreSnapshot?: (serverId: string, projectId: string | null) => Promise<void>;
  /** Инъекция сна для тестов ожидания слота. */
  sleep?: (ms: number) => Promise<void>;
}

/** Корень проектов на платформе по умолчанию — то же значение, что зашито в
 *  `fd-restore-apply` и в `project-service.ts`'s `createProject`. */
export const DEFAULT_SITES_ROOT = '/srv/frostdeploy';

/**
 * Где на ЦЕЛИ лежит дерево проектов (§6.17).
 *
 * Правду об этом знали ТРИ места и расходились:
 *   * панель — из своего `FD_BASE_DIR || /srv/frostdeploy`. Это окружение
 *     ПАНЕЛИ, а восстановление идёт на цель, у которой корень может быть свой;
 *   * хелпер — из ПЕРВОЙ строки `/etc/frostdeploy/base-dirs` (BKP-F21);
 *   * `projects.base_dir` — единственная строка, знающая, где проект РЕАЛЬНО
 *     лежит, потому что её записал деплой, — не читал никто.
 * На хосте с нестандартным корнем панель строила `--include` не по тому пути,
 * и восстановление кончалось `nothing_matched` — без единой подсказки почему.
 *
 * Теперь корень берётся из `projects.base_dir` цели (`<корень>/<имя>` →
 * `dirname`), а платформенный дефолт остаётся запасным для случая, когда
 * строки проекта у панели нет вовсе (восстановление на сервер, где проект
 * заведён вне панели).
 */
/** Строка проекта на ЦЕЛИ, если панель её знает (§6.10, §6.17). */
function targetProjectRow(
  deps: RestoreDeps,
  t: RestoreTarget,
): { id: string; baseDir: string } | undefined {
  return deps.db
    .select({ id: projects.id, baseDir: projects.baseDir })
    .from(projects)
    .where(and(eq(projects.serverId, t.targetServerId), eq(projects.name, t.projectSlug)))
    .get();
}

/** Id проекта на цели, или null — восстановление на сервер, где проект заведён
 *  вне панели, законно и не повод отказываться от снимка сервера. */
function targetProjectId(deps: RestoreDeps, t: RestoreTarget): string | null {
  return targetProjectRow(deps, t)?.id ?? null;
}

export function targetSitesRoot(deps: RestoreDeps, t: RestoreTarget): string {
  if (deps.sitesRoot) return deps.sitesRoot;
  const baseDir = targetProjectRow(deps, t)?.baseDir.replace(/\/+$/, '');
  if (baseDir?.startsWith('/')) {
    const root = baseDir.slice(0, baseDir.lastIndexOf('/'));
    // `dirname` корня верхнего уровня — пустая строка; такой проект лежал бы
    // прямо в `/`, и корнем это назвать нельзя.
    if (root.startsWith('/')) return root;
  }
  return process.env.FD_BASE_DIR || DEFAULT_SITES_ROOT;
}

async function targetExecutor(deps: RestoreDeps, serverId: string): Promise<Executor> {
  if (deps.targetExecutorFor) return deps.targetExecutorFor(serverId);
  const server = deps.db.select().from(servers).where(eq(servers.id, serverId)).get();
  if (!server) throw new Error(`Server ${serverId} not found`);
  return getExecutor(server, deps.resolvePrivateKey);
}

/**
 * Разрешает snapshotId в конкретный снимок СЛОЯ САЙТОВ, или бросает.
 *
 * Страж на сервере, а не только в UI (аудит слоёв 2026-08-17): диалог прячет
 * снимки платформы (BKP-F14), но ручку зовут и скрипты, и повторённые
 * запросы. Без проверки снимок platform принимался, репозиторий полностью
 * распаковывался — и только потом restore честно падал с «nothing matched»,
 * диагностируемым разве что по журналу. Хуже с `latest`: restic разрешал его
 * в самый свежий снимок ВСЕГО репозитория — на хосте панели это запросто
 * platform, а «последний» значил не то, что думает оператор. Теперь `latest`
 * разрешается внутри слоя сайтов ДО всей работы, и дальше везде ходит
 * конкретный id.
 *
 * Снимок без тегов пропускаем (см. instanceFromTags: не угадываем) — это
 * зеркалит поведение диалога.
 */
export async function resolveSitesSnapshot(
  local: Executor,
  env: Record<string, string>,
  snapshotId: string,
): Promise<string> {
  const args = ['snapshots', '--json', '--no-lock'];
  if (snapshotId === 'latest') args.push('--tag', instanceTag('sites'), '--latest', '1');
  else args.push(snapshotId);

  const result = await local.exec(resticBin(), args, {
    env,
    cleanEnv: true,
    timeout: SNAPSHOTS_TIMEOUT_MS,
    allowNonZero: true,
  });
  if (result.exitCode !== 0) {
    const redact = redactValues(Object.values(env));
    throw new Error(
      redact(
        `restic snapshots exited ${result.exitCode}: ${result.stderr || result.stdout}`.trim(),
      ),
    );
  }
  const entries = parseResticSnapshotsJson(result.stdout);
  const entry = entries[entries.length - 1];
  const id = entry?.id ?? entry?.short_id;
  if (!entry || !id) {
    throw new Error(
      snapshotId === 'latest'
        ? 'в репозитории нет ни одного снимка слоя сайтов'
        : `снимок ${snapshotId} не найден в репозитории`,
    );
  }
  if (instanceFromTags(entry.tags) === 'platform') {
    throw new Error(
      `снимок ${id.slice(0, 8)} принадлежит слою платформы — данных проектов в нём нет; ` +
        'выбери снимок слоя сайтов',
    );
  }
  return id;
}

export async function runRestoreDryRun(
  deps: RestoreDeps,
  t: RestoreTarget,
): Promise<RestoreDryRunPlan> {
  assertValidTarget(t);
  const sitesRoot = targetSitesRoot(deps, t);
  const local = deps.localExecutor ?? new LocalExecutor();

  const resolved = resolveResticEnv(deps.db, t.sourceServerId, deps.resticEnvOverride);
  if (!resolved.ok) throw new Error(resolved.reason);

  const snapshotId = await resolveSitesSnapshot(local, resolved.env, t.snapshotId);
  t = { ...t, snapshotId };

  const ls = await local.exec(resticBin(), ['ls', '--json', '--no-lock', t.snapshotId], {
    env: resolved.env,
    cleanEnv: true,
    timeout: LS_TIMEOUT_MS,
    allowNonZero: true,
  });
  if (ls.exitCode !== 0) {
    const redact = redactValues(Object.values(resolved.env));
    throw new Error(redact(`restic ls exited ${ls.exitCode}: ${ls.stderr || ls.stdout}`.trim()));
  }
  const entries = parseResticLsJson(ls.stdout);

  // What already exists on the target, relative to the project's shared/.
  const target = await targetExecutor(deps, t.targetServerId);
  const projectDir = `${sitesRoot.replace(/\/$/, '')}/${t.projectSlug}`;
  const sharedDir = `${projectDir}/shared`;

  // ─── Цель обязана существовать, и dry-run обязан это сказать (BKP-F28) ────
  //
  // Живой прогон 2026-09-02, восстановление на ВТОРОЙ сервер: план показал
  // «файлов 1, создано 1, перезаписано 0» — то есть чистый успех, — а
  // настоящий прогон через секунду отказался на стадии apply: «project
  // 'fd-test-astro' does not exist at /srv/frostdeploy/fd-test-astro —
  // deploy it first».
  //
  // Причина ровно в строке ниже: `find … 2>/dev/null || true` не различает
  // «каталога нет» и «каталог пуст». На СВОЁМ сервере это незаметно, потому
  // что проект там почти всегда есть; на чужом — это основной случай, ради
  // которого второй сервер и покупают.
  //
  // Проверка идёт ДО листинга и повторяет условие хелпера (`[[ -d ... ]]` в
  // scripts/fd-restore-apply) дословно, включая текст: владелец должен
  // увидеть одну и ту же фразу, а не две похожие.
  const exists = await target.execShell(
    `test -d ${shellQuote(projectDir)} && echo yes || echo no`,
    { timeout: FIND_TIMEOUT_MS, allowNonZero: true },
  );
  if (exists.stdout.trim() !== 'yes') {
    throw new Error(`project '${t.projectSlug}' does not exist at ${projectDir} — deploy it first`);
  }

  const { existing, lowerBound } = await listExistingOnTarget(
    target,
    sharedDir,
    t.projectSlug,
    sitesRoot,
  );

  return planFromListing(entries, existing, sitesRoot, t, lowerBound);
}

/**
 * `--root` для хелпера — ТОЛЬКО когда корень нестандартный (§6.17).
 *
 * На платформенном корне аргумент не нужен: хелпер и без него выберет ровно
 * его. Молчание в этом случае не косметика, а совместимость — хост с базовой
 * линией старше глагола `--root` отверг бы неизвестный аргумент и сломал бы
 * восстановление там, где сегодня всё работает. На НЕстандартном корне
 * восстановление и так не работало (панель и хелпер расходились в путях), так
 * что требование свежей базовой линии там ничего не ломает, а отказ хелпера
 * прямо называет причину.
 */
function rootArgs(sitesRoot: string): string[] {
  const root = sitesRoot.replace(/\/+$/, '');
  return root === DEFAULT_SITES_ROOT ? [] : ['--root', root];
}

/**
 * Что уже лежит в `shared/` проекта на ЦЕЛИ (§6.17).
 *
 * Основной путь — читающий глагол root-хелпера `fd-restore-apply
 * --list-existing`: он видит всё дерево. Прежний единственный путь —
 * `find` от имени НЕПРИВИЛЕГИРОВАННОГО ssh-пользователя — на хосте самой
 * панели внутрь каталогов проекта не входит (они принадлежат `fd-<slug>`, а
 * `applyProjectOwnership`/`fd-restore-apply` дают панели вход через ГРУППУ
 * только там, где она владелец). Невидимый файл считался «созданным», и план
 * обещал «перезаписано 0» ровно там, где восстановление перезаписывало живое.
 * Наблюдалось вживую.
 *
 * Откат на прежний путь остаётся и обязан остаться: на хосте с базовой линией
 * старше этого глагола хелпер отвергнет аргумент, и падать из-за ПЛАНА — то
 * есть из-за read-only действия — было бы хуже, чем показать оценку. Но
 * оценка честно помечается: `lowerBound` доезжает до интерфейса словом «не
 * меньше».
 */
async function listExistingOnTarget(
  target: Executor,
  sharedDir: string,
  projectSlug: string,
  sitesRoot: string,
): Promise<{ existing: Set<string>; lowerBound: boolean }> {
  const listed = await target.exec(
    'sudo',
    [RESTORE_APPLY_HELPER, '--list-existing', '--project', projectSlug, ...rootArgs(sitesRoot)],
    { timeout: FIND_TIMEOUT_MS, allowNonZero: true },
  );
  if (listed.exitCode === 0) {
    const lines = listed.stdout.split('\n').map((l) => l.trim());
    // Последняя строка — JSON-хвост общего контракта хелпера; всё до неё пути.
    const paths = lines.filter((l) => l !== '' && !l.startsWith('{'));
    return { existing: new Set(paths), lowerBound: false };
  }
  console.warn(
    `[backup-restore] ${projectSlug}: fd-restore-apply --list-existing unavailable ` +
      `(exit ${listed.exitCode}) — falling back to an unprivileged find; ` +
      '«перезаписано» в плане станет оценкой снизу',
  );

  const found = await target.execShell(
    `find ${shellQuote(sharedDir)} -type f 2>/dev/null || true`,
    {
      timeout: FIND_TIMEOUT_MS,
      allowNonZero: true,
    },
  );
  const existing = new Set<string>(
    found.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith(`${sharedDir}/`))
      .map((line) => line.slice(sharedDir.length + 1)),
  );
  return { existing, lowerBound: true };
}

// ── runRestore ────────────────────────────────────────────────────────────

/**
 * Бюджеты двух самых долгих стадий. Экспортированы не для внешних вызовов, а
 * потому что от них зависит потолок продления лиза очереди
 * (`queue/job-queue.ts`'s `maxLeaseMsFor('restore')`, §6.17): лиз, который
 * протухает раньше конца работы, снимает эксклюзивность сервера и пускает
 * деплой ПАРАЛЛЕЛЬНО с идущим восстановлением. Связь держит тест
 * `server/src/queue/__tests__/lease-budget.test.ts`.
 */
export const RESTORE_TIMEOUT_MS = 60 * 60_000; // moving real data; give it room
export const APPLY_TIMEOUT_MS = 30 * 60_000;

export interface RunRestoreResult {
  ok: boolean;
  stageFailed: string | null;
  details: string | null;
  filesRestored: number | null;
  bytesRestored: number | null;
  /** Сколько файлов хелпер создал / перезаписал (§6.17). null до стадии apply. */
  filesCreated: number | null;
  filesOverwritten: number | null;
}

/** Пустой исход — используется всеми ранними отказами, чтобы новое поле
 *  результата нельзя было забыть в одной из веток. */
function failed(stageFailed: string, details: string | null): RunRestoreResult {
  return {
    ok: false,
    stageFailed,
    details,
    filesRestored: null,
    bytesRestored: null,
    filesCreated: null,
    filesOverwritten: null,
  };
}

// One restore at a time in-process — same reasoning and mechanism as
// backup-drill's drillInFlight (see that module's concurrency-guard comment).
let restoreInFlight = false;

/**
 * Сколько ЖДАТЬ освобождения слота, прежде чем сдаться (§6.17).
 *
 * Очередь сериализует джобы ПО СЕРВЕРУ (`claimNextJob`), а single-flight здесь
 * — по ПРОЦЕССУ: панельный scratch и восстановление одно на процесс. Значит
 * два восстановления на РАЗНЫЕ серверы очередь честно забирает
 * одновременно — и второе получало `already_in_progress`, то есть падало
 * failed-джобой с красной строкой в истории, хотя владелец не сделал ничего
 * неправильного и повторить пришлось бы руками.
 *
 * Почему ЖДЁМ, а не переочередь: вернуть джоб в `queued` изнутри обработчика
 * нельзя — сразу после его возврата `job-queue.ts` пишет терминальный статус
 * и затёр бы запись (порядок операций очереди, а не наша). Ожидание же
 * бесплатно и честно: джоб уже держит эксклюзивность СВОЕГО сервера, и то,
 * что он её держит, пока стоит в очереди на слот, — ровно правда. Потолок
 * лиза для типа `restore` (3 часа, `maxLeaseMsFor`) заведомо перекрывает это
 * окно плюс сам прогон.
 */
const SLOT_WAIT_MS = 30 * 60_000;
const SLOT_POLL_MS = 2_000;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Занимает слот single-flight, дожидаясь чужого прогона до `deadline`.
 *
 * Проверка и захват (`if (!restoreInFlight) { restoreInFlight = true; }`) —
 * ОДИН синхронный участок между await'ами, поэтому двое ждущих не могут
 * увидеть свободный слот одновременно: это и есть весь замок.
 */
async function acquireRestoreSlot(
  waitMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (!restoreInFlight) {
      restoreInFlight = true;
      return true;
    }
    if (Date.now() >= deadline) return false;
    await sleep(Math.min(SLOT_POLL_MS, Math.max(1, deadline - Date.now())));
  }
}

// Текущая стадия работающего восстановления — единственный источник живого
// прогресса для UI (restore_runs пишется одной вставкой в конце, поллить до
// того нечего). In-memory достаточно: воркер очереди живёт в процессе панели,
// а single-flight выше гарантирует не больше одного restore на процесс.
let activeRestoreStage: RestoreStage | null = null;
const setStage = (s: RestoreStage): void => {
  activeRestoreStage = s;
};

/** Стадия работающего восстановления, null когда restore не идёт. */
export function getActiveRestoreStage(): RestoreStage | null {
  return activeRestoreStage;
}

/**
 * Performs one granular restore and records it in `restore_runs` whatever
 * the outcome (except the in-flight refusal — nothing was attempted).
 * Never throws for an expected failure; `Server not found` throws (caller bug).
 */
export async function runRestore(deps: RestoreDeps, t: RestoreTarget): Promise<RunRestoreResult> {
  assertValidTarget(t);
  const label = `${t.sourceServerId}→${t.targetServerId}/${t.projectSlug}`;
  const waitMs = deps.slotWaitMs ?? SLOT_WAIT_MS;
  if (restoreInFlight) {
    console.warn(
      `[backup-restore] ${label}: another restore is in progress — waiting up to ${Math.round(waitMs / 1000)}s for the slot`,
    );
  }
  // §6.17: очередь пускает восстановления на РАЗНЫЕ серверы одновременно,
  // а слот здесь один на процесс. Раньше второе падало failed-джобой; теперь
  // оно ждёт своей очереди и падает только если не дождалось.
  if (!(await acquireRestoreSlot(waitMs, deps.sleep ?? defaultSleep))) {
    console.warn(`[backup-restore] ${label}: gave up waiting for the restore slot`);
    return failed(
      'already_in_progress',
      `another restore held the slot for longer than ${Math.round(waitMs / 1000)}s`,
    );
  }
  activeRestoreStage = 'restic_restore';
  try {
    return await runRestoreOnce(deps, t, label);
  } finally {
    restoreInFlight = false;
    activeRestoreStage = null;
  }
}

async function runRestoreOnce(
  deps: RestoreDeps,
  t: RestoreTarget,
  label: string,
): Promise<RunRestoreResult> {
  const { db } = deps;
  const nowFn = deps.now ?? (() => new Date());
  const sitesRoot = targetSitesRoot(deps, t);
  const local = deps.localExecutor ?? new LocalExecutor();

  const sourceServer = db.select().from(servers).where(eq(servers.id, t.sourceServerId)).get();
  if (!sourceServer) throw new Error(`Server ${t.sourceServerId} not found`);
  const targetServer = db.select().from(servers).where(eq(servers.id, t.targetServerId)).get();
  if (!targetServer) throw new Error(`Server ${t.targetServerId} not found`);

  const startedAt = nowFn();
  let ok = true;
  let stageFailed: string | null = null;
  let details: string | null = null;
  let filesRestored: number | null = null;
  let bytesRestored: number | null = null;
  let filesCreated: number | null = null;
  let filesOverwritten: number | null = null;
  /** Сколько файлов панель реально отгрузила — вход сверки с ответом хелпера. */
  let uploadedFiles: number | null = null;
  /** §6.10: снимок перед перезаписью не снялся — предупреждение, не отказ. */
  let snapshotWarning: string | null = null;

  let scratch: string | null = null;
  let remoteStaging: string | null = null;
  let targetExec: Executor | null = null;

  const resolved = resolveResticEnv(db, t.sourceServerId, deps.resticEnvOverride);
  if (!resolved.ok) {
    return recordAndReturn(db, t, startedAt, nowFn, failed('not_configured', resolved.reason));
  }
  const redact = redactValues(Object.values(resolved.env));

  // Страж слоя — до всей работы (см. resolveSitesSnapshot): снимок платформы
  // и слоеслепой `latest` отбиваются здесь, а не после полной распаковки.
  try {
    t = { ...t, snapshotId: await resolveSitesSnapshot(local, resolved.env, t.snapshotId) };
  } catch (err) {
    return recordAndReturn(
      db,
      t,
      startedAt,
      nowFn,
      failed('wrong_layer', redact(err instanceof Error ? err.message : String(err))),
    );
  }

  try {
    mkdirSync(scratchRootDir(), { recursive: true });
    sweepOrphanedRestoreScratch(scratchRootDir());
    scratch = mkdtempSync(join(scratchRootDir(), SCRATCH_PREFIX));

    // 1. restic restore into panel scratch, narrowed to this project.
    const restoreResult = await local.exec(
      resticBin(),
      [
        'restore',
        t.snapshotId,
        '--target',
        scratch,
        ...buildIncludeArgs(sitesRoot, t),
        '--retry-lock=10m',
      ],
      { env: resolved.env, cleanEnv: true, timeout: RESTORE_TIMEOUT_MS, allowNonZero: true },
    );
    if (restoreResult.exitCode !== 0) {
      ok = false;
      stageFailed = 'restic_restore';
      details = redact(
        `restic restore exited ${restoreResult.exitCode}: ${restoreResult.stderr || restoreResult.stdout}`.trim(),
      );
    }

    // 2. Overlay staged DB copies, locate the tree to upload.
    let uploadTree: string | null = null;
    if (ok) {
      setStage('overlay');
      const shared = overlayStagedDbs(scratch, sitesRoot, t.projectSlug);
      if (shared === null) {
        ok = false;
        stageFailed = 'nothing_matched';
        details = `snapshot ${t.snapshotId} contains nothing under ${liveIncludePath(sitesRoot, t)}`;
      } else {
        // Build the upload dir: exactly one top-level entry `shared/`
        // (fd-restore-apply's contract), holding either the whole tree or
        // just the requested subtree.
        const upload = join(scratch, 'upload');
        const srcSubtree = t.subpath ? join(shared, t.subpath) : shared;
        if (!existsSync(srcSubtree)) {
          ok = false;
          stageFailed = 'nothing_matched';
          details = `snapshot ${t.snapshotId} contains nothing under shared/${t.subpath ?? ''}`;
        } else {
          const destSubtree = t.subpath
            ? join(upload, 'shared', t.subpath)
            : join(upload, 'shared');
          mkdirSync(join(destSubtree, '..'), { recursive: true });
          if (statSync(srcSubtree).isDirectory()) {
            cpSync(srcSubtree, destSubtree, { recursive: true });
          } else {
            cpSync(srcSubtree, destSubtree);
          }
          uploadTree = upload;
        }
      }
    }

    // 3. Validate every SQLite file about to be shipped.
    if (ok && uploadTree) {
      setStage('sqlite_validate');
      // Снимок содержимого ДО валидации: read-only открытие WAL-базы обязано
      // создать -wal/-shm рядом с файлом (задокументировано на собственном
      // опыте в s3-backup-service.ts), и read-only соединение не может их
      // удалить. Всё, чего не было до валидации, не должно уехать на сервер:
      // свежий пустой -wal, положенный root'ом поверх живого -wal работающего
      // сайта, — это откат зафиксированных транзакций (аудит 2026-08-17).
      const beforeValidation = new Set(walkFiles(uploadTree));
      for (const dbFile of findSqliteFiles(uploadTree)) {
        const verdict = validateSqliteFile(dbFile);
        if (!verdict.ok) {
          ok = false;
          stageFailed = 'sqlite_validate';
          details = `${relative(uploadTree, dbFile)}: ${verdict.reason}`;
          break;
        }
      }
      for (const file of walkFiles(uploadTree)) {
        if (!beforeValidation.has(file)) rmSync(file, { force: true });
      }
      // Считаем ПОСЛЕ уборки сайдкаров: это ровно то число файлов, которое
      // увидит `find -type f` внутри хелпера. Вход сверки плана с фактом.
      if (ok) uploadedFiles = walkFiles(uploadTree).length;
    }

    // 4. Transport to the target server's staging.
    if (ok && uploadTree) {
      setStage('transport');
      targetExec = await targetExecutor(deps, t.targetServerId);
      const home = (await targetExec.execShell(CALLER_HOME_CMD)).stdout.trim();
      if (!home.startsWith('/')) {
        throw new Error(
          `cannot resolve target home directory from passwd (got '${home}') — ` +
            'fd-restore-apply accepts staged trees only under the caller’s passwd home',
        );
      }
      const stagingName = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      remoteStaging = `${home}/${REMOTE_STAGING_DIRNAME}/${stagingName}`;
      try {
        if (targetServer.isLocal) {
          await targetExec.execShell(
            `mkdir -p ${shellQuote(remoteStaging)} && cp -R ${shellQuote(uploadTree)}/. ${shellQuote(remoteStaging)}/`,
          );
        } else {
          await targetExec.execShell(`mkdir -p ${shellQuote(remoteStaging)}`);
          const rsync = deps.rsync ?? rsyncPush;
          const ssh = await getSshTarget(targetServer, deps.resolvePrivateKey);
          await rsync(ssh, uploadTree, remoteStaging);
        }
      } catch (err) {
        ok = false;
        stageFailed = 'transport';
        details = redact(err instanceof Error ? err.message : String(err));
      }
    }

    // 4b. §6.10: внеочередной снимок ЖИВЫХ данных — последнее, что происходит
    // до их перезаписи. Позже нельзя (данные уже заменены), раньше незачем
    // (восстановление может не дойти до записи). Провал НЕ блокирует: владелец
    // запросил восстановление явно, с повторным вводом пароля, и обычно в тот
    // момент, когда что-то уже сломалось — «нельзя восстановиться, потому что
    // не снялся бэкап» это отказ в обслуживании в худшую минуту. Но и молчать
    // нельзя: факт уезжает в `details` строки restore_runs.
    if (ok && remoteStaging && targetExec) {
      setStage('pre_restore_snapshot');
      const takeSnapshot =
        deps.preRestoreSnapshot ??
        ((serverId: string, projectId: string | null) =>
          runPreRestoreSnapshot(
            { db, resolvePrivateKey: deps.resolvePrivateKey },
            serverId,
            projectId,
            (line) => console.log(`[backup-restore] ${label}: ${line}`),
          ));
      try {
        await takeSnapshot(t.targetServerId, targetProjectId(deps, t));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        snapshotWarning = `снимок перед перезаписью не снялся: ${message}`;
        console.warn(`[backup-restore] ${label}: ${snapshotWarning}`);
      }
    }

    // 5. Apply via the root helper.
    if (ok && remoteStaging && targetExec) {
      setStage('apply');
      const apply = await targetExec.exec(
        'sudo',
        [
          RESTORE_APPLY_HELPER,
          '--from',
          remoteStaging,
          '--project',
          t.projectSlug,
          ...rootArgs(sitesRoot),
        ],
        { timeout: APPLY_TIMEOUT_MS, allowNonZero: true },
      );
      type ApplyReply = {
        ok?: boolean;
        error?: string;
        files?: number;
        bytes?: number;
        created?: number;
        overwritten?: number;
      };
      let parsed: ApplyReply | null = null;
      const jsonLine = apply.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('{'))
        .pop();
      if (jsonLine) {
        try {
          parsed = JSON.parse(jsonLine) as ApplyReply;
        } catch {
          parsed = null;
        }
      }
      if (apply.exitCode !== 0 || !parsed?.ok) {
        ok = false;
        stageFailed = 'apply';
        details = redact(
          parsed?.error ??
            `fd-restore-apply exited ${apply.exitCode}: ${apply.stderr || apply.stdout}`.trim(),
        );
      } else {
        filesRestored = parsed.files ?? null;
        bytesRestored = parsed.bytes ?? null;
        // §6.17: вторая половина ответа хелпера. Раньше падала на пол, и
        // «сколько живых файлов реально перезаписано» узнать было негде —
        // ни в API, ни в истории, ни постфактум.
        filesCreated = parsed.created ?? null;
        filesOverwritten = parsed.overwritten ?? null;

        // Сверка плана с фактом. Панель знает ДВА своих числа и одно чужое:
        // сколько файлов она отгрузила и что хелпер про них сказал. Молчаливое
        // расхождение здесь означает, что дерево между отгрузкой и apply
        // изменилось (или что арифметика хелпера разъехалась с его же
        // обходом) — то есть восстановлено НЕ то, что показывали владельцу.
        // Это не отказ: файлы уже на месте, отказ прятал бы факт (тот же
        // принцип, что у пост-обработки dropDatabase). Предупреждение едет в
        // `details` успешной строки, откуда его показывает страница бэкапов.
        const notes: string[] = [];
        if (
          filesCreated !== null &&
          filesOverwritten !== null &&
          filesRestored !== null &&
          filesCreated + filesOverwritten !== filesRestored
        ) {
          notes.push(
            `хелпер отчитался несогласованно: created=${filesCreated} + overwritten=${filesOverwritten} ≠ files=${filesRestored}`,
          );
        }
        if (uploadedFiles !== null && filesRestored !== null && uploadedFiles !== filesRestored) {
          notes.push(
            `панель отгрузила ${uploadedFiles} файл(ов), хелпер применил ${filesRestored}`,
          );
        }
        if (notes.length) {
          details = `расхождение плана с фактом: ${notes.join('; ')}`;
          console.warn(`[backup-restore] ${label}: ${details}`);
        }
        // §6.10: провал снимка перед перезаписью — не отказ, но и не молчание.
        if (snapshotWarning !== null) {
          details = details === null ? snapshotWarning : `${snapshotWarning}; ${details}`;
        }
      }
    }
  } catch (err) {
    ok = false;
    stageFailed = stageFailed ?? 'unexpected_error';
    details = redact(err instanceof Error ? err.message : String(err));
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    // Remote staging holds unencrypted restored data — best-effort removal.
    if (remoteStaging && targetExec) {
      try {
        await targetExec.execShell(`rm -rf ${shellQuote(remoteStaging)}`);
      } catch (err) {
        console.warn(
          `[backup-restore] ${label}: failed to remove remote staging: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  const result: RunRestoreResult = {
    ok,
    stageFailed,
    details,
    filesRestored,
    bytesRestored,
    filesCreated,
    filesOverwritten,
  };
  if (ok) {
    console.log(`[backup-restore] ${label}: ok, files=${filesRestored}, snapshot=${t.snapshotId}`);
  } else {
    console.error(
      `[backup-restore] ${label}: FAILED at ${stageFailed} (snapshot=${t.snapshotId}): ${details}`,
    );
  }
  return recordAndReturn(db, t, startedAt, nowFn, result);
}

// ── Queue integration (stage 7b, task 4) ──────────────────────────────────

/**
 * Enqueues a restore as a `restore` job. NAMED DECISION: the job's serverId
 * is the TARGET server — claimNextJob's type-blind per-server exclusion
 * (job-queue.ts) then serializes it with any deploy/backup touching the same
 * tree, while reading the SOURCE server's bucket needs no queue lock (restic
 * repository locking covers that side). No coalescing on purpose: restores
 * are explicit one-off operator actions, and re-applying the same snapshot
 * is idempotent by construction (same bytes, same paths).
 */
export function enqueueRestore(db: DbClient, t: RestoreTarget): { jobId: string } {
  assertValidTarget(t);
  const row = db
    .insert(jobsTable)
    .values({
      type: 'restore',
      serverId: t.targetServerId,
      payload: JSON.stringify(t),
      status: 'queued',
    })
    .returning({ id: jobsTable.id })
    .get();
  return { jobId: row.id };
}

export interface RestoreJobDeps {
  db: DbClient;
  resolvePrivateKey: PrivateKeyResolver;
}

/**
 * Queued-job handler: run the restore and THROW on failure so job-queue.ts
 * records `jobs.status='failed'` — same contract as runBackupJob. The
 * restore_runs row is written by runRestore itself, whatever the outcome.
 */
export async function runRestoreJob(deps: RestoreJobDeps, job: { payload: string }): Promise<void> {
  const t = JSON.parse(job.payload) as RestoreTarget;
  const result = await runRestore({ db: deps.db, resolvePrivateKey: deps.resolvePrivateKey }, t);
  if (!result.ok) {
    throw new Error(`restore failed at ${result.stageFailed}: ${result.details ?? 'no details'}`);
  }
}

function recordAndReturn(
  db: DbClient,
  t: RestoreTarget,
  startedAt: Date,
  nowFn: () => Date,
  result: RunRestoreResult,
): RunRestoreResult {
  db.insert(restoreRuns)
    .values({
      serverId: t.sourceServerId,
      targetServerId: t.targetServerId,
      projectSlug: t.projectSlug,
      subpath: t.subpath ?? null,
      snapshotId: t.snapshotId,
      startedAt: startedAt.toISOString(),
      finishedAt: nowFn().toISOString(),
      ok: result.ok,
      stageFailed: result.stageFailed,
      details: result.details,
      filesRestored: result.filesRestored,
      bytesRestored: result.bytesRestored,
      filesCreated: result.filesCreated,
      filesOverwritten: result.filesOverwritten,
    })
    .run();
  return result;
}
