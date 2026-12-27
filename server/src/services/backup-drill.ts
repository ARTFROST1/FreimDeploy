import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import Database from 'better-sqlite3';
import { and, desc, eq, isNull, or } from 'drizzle-orm';
import { restoreDrills, servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Executor } from '../lib/executor/types.js';
import { LocalExecutor } from '../lib/executor/local.js';
import { redactValues } from '../lib/executor/spawn.js';
import { validateSqliteFile } from '@fd/db';
import {
  resticBin,
  resolveResticEnv,
  parseResticSnapshotsJson,
  panelScratchRoot,
  instanceTag,
} from './backup-restic-env.js';
import { verifyManifest } from './snapshot-manifest.js';
import {
  isServerBackupConfigured,
  serverBackupInstances,
  type BackupInstance,
} from './backup-provision.js';

/**
 * Stage 6, task 2 (docs/superpowers/plans/2026-08-15-backups-stage6-verification.md):
 * restore drills + weekly `restic check`. Spec §12.2's principle (Google SRE,
 * quoted in the plan): "you only know you can recover if you actually do
 * so" — a drill restores a REAL snapshot and validates the bytes, it does
 * not just check that a snapshot object exists.
 *
 * Both `runDrill` and `runCheck` share the exact same panel-side restic
 * plumbing `runPrune` (backup-prune.ts) established: the panel runs restic
 * itself, from its own host, against the server's S3 bucket directly — no
 * SSH, no client-server involvement — using the full S3 credentials +
 * repository password already held in `settings`. That plumbing (resticBin,
 * env resolution, not-configured skip) now lives in backup-restic-env.ts,
 * shared by both this module and backup-prune.ts.
 */

// ── Scratch directory ─────────────────────────────────────────────────────

/**
 * Root directory under which every drill gets its own scratch subdirectory.
 * Overridable only for tests (FD_BACKUP_RESTORE_ROOT) — the same pattern
 * resticBin() uses for FD_RESTIC_BIN. В продакшене это выделенный каталог
 * ПАНЕЛИ (`panelScratchRoot`, см. его док про BKP-F13: каталог агента здесь
 * стоял ошибочно и давал EACCES на каждом запуске) — не внутри дерева сайтов
 * и не внутри дерева релизов, so a drill restoring arbitrary snapshot content can never
 * land inside — let alone overwrite — a live deploy by construction: every
 * path this module writes to is built by joining under this root or under
 * the unique `mkdtempSync` result, never from caller-supplied identifiers
 * like snapshotId (which never touches a path at all).
 *
 * ISOLATION — what is and is not guaranteed here (named risk, spec §12.2
 * mentions `systemd-run --property=PrivateTmp --property=ProtectSystem=strict`
 * as the eventual production wrapping): `runDrill` itself is a plain async
 * function running in the panel's own node process, NOT wrapped by
 * `systemd-run` — that wrapping is not implemented by this task and is
 * tracked as a named risk in ROADMAP.md (§6.7). What IS guaranteed by this
 * module alone: (1) a fresh, uniquely-named directory per invocation
 * (`mkdtempSync`'s crypto-random suffix — two concurrent or repeated drills
 * never collide), (2) every path touched is confined under this dedicated
 * root, distinct from `/srv/frostdeploy` (sites) and the panel's own data
 * directory, and (3) the directory is removed by `runDrill`'s own
 * `finally` on every IN-PROCESS outcome — success, validation failure, or an
 * unexpected exception alike — because what lands there is UNENCRYPTED
 * plaintext (that is the entire point of validating it), so a leftover
 * directory is a real exposure, not just untidiness.
 *
 * CRASH RECOVERY: a `finally` block only runs if the process is still alive
 * to run it. `kill -9`, an OOM kill, or a host reboot mid-drill skips it
 * entirely, leaving an unencrypted scratch directory behind with nothing
 * in-process left to clean it up — the exact failure mode
 * `packages/db/src/client.ts` already guards against for its own orphaned
 * `.candidate`/`.restore` staging files (swept on boot, before anything
 * trusts the live database). `sweepOrphanedScratch` (below) is this
 * module's equivalent: called at the very start of every `runDrill`, before
 * that run's own `mkdtempSync`, it removes every `drill-*` directory
 * already sitting under this root — by construction, at that point in time,
 * every such directory is either a run that already reached its own
 * `finally` (in which case it wouldn't be here at all) or a run that never
 * did, i.e. crash debris. Drills are sequential (the plan's daily-tick
 * scheduler runs one target at a time — see docs/superpowers/plans/
 * 2026-08-15-backups-stage6-verification.md, Задача 2), so there is never a
 * second, concurrently active `runDrill` whose live scratch directory this
 * sweep could delete out from under it.
 */
const scratchRootDir = panelScratchRoot;

/** Prefix every drill scratch directory is created with — `sweepOrphanedScratch`
 *  only ever touches entries matching this, never anything else that might
 *  end up under the same root. */
const SCRATCH_PREFIX = 'drill-';

/**
 * Removes every leftover `drill-*` directory directly under `root` — crash
 * debris from a `runDrill` that never reached its own `finally` (see
 * `scratchRootDir`'s doc, "CRASH RECOVERY"). Mirrors
 * `packages/db/src/client.ts`'s sweep of orphaned restore-staging files: no
 * validation, no "is this really abandoned" check — anything with this
 * prefix under this dedicated root is, by construction, drill scratch and
 * nothing else, so its mere presence here (found by a run that has not yet
 * created its OWN scratch directory) is sufficient to call it an orphan.
 *
 * Best-effort per entry: a permission error or a raced deletion on one
 * orphan must not abort the drill that is about to run, and must not stop
 * the sweep from trying the rest — it only means that one entry is retried
 * on the next call.
 */
export function sweepOrphanedScratch(root: string): void {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return; // root does not exist yet (first ever drill) — nothing to sweep
  }
  for (const entry of entries) {
    if (!entry.startsWith(SCRATCH_PREFIX)) continue;
    try {
      rmSync(join(root, entry), { recursive: true, force: true });
    } catch (err) {
      console.warn(
        `[backup-drill] failed to sweep orphaned scratch ${entry}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

// ── Drill target selection (pure) ─────────────────────────────────────────

export interface DrillServerCandidate {
  serverId: string;
  instance: BackupInstance;
  /** ISO timestamp of the last SUCCESSFUL drill for this server, or null if never. */
  lastDrillSuccessAt: string | null;
  /**
   * Snapshot ids available for this server's repository, ordered
   * OLDEST-FIRST (the same order `restic snapshots --json` returns by
   * default — mirrors backup-prune.ts's `parseResticSnapshotsJson` reading
   * of that same command). The LAST element is treated as "the most recent
   * snapshot" and is excluded from random selection (spec §12.2: a random
   * snapshot, never the latest — otherwise only one happy path is ever
   * tested, the AWS Backup Restore Testing model the plan cites).
   */
  snapshotIds: string[];
}

export interface DrillTarget {
  serverId: string;
  instance: BackupInstance;
  snapshotId: string;
}

/** `null` reads as "never drilled" — sorts as infinitely stale, highest priority. */
function drillAgeMs(now: Date, lastDrillSuccessAt: string | null): number {
  if (lastDrillSuccessAt === null) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(lastDrillSuccessAt);
  // Malformed data is treated the same as "never" rather than NaN silently
  // losing every comparison below — the drill runner must never let a
  // corrupt timestamp make a target invisible to the ranking.
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : now.getTime() - parsed;
}

/**
 * Picks a random snapshot id, excluding the most recent one (`snapshotIds`'s
 * last element), UNLESS there is only one snapshot in the repository at all
 * — in that degenerate case there is no other choice, so the sole snapshot
 * is used (drilling nothing is worse than drilling the only copy that
 * exists).
 */
function pickRandomNotLast(snapshotIds: string[], rng: () => number): string {
  if (snapshotIds.length === 1) return snapshotIds[0]!;
  const pool = snapshotIds.slice(0, -1);
  const idx = Math.min(Math.floor(rng() * pool.length), pool.length - 1);
  return pool[idx]!;
}

/**
 * Chooses which server to drill today and which of its snapshots to
 * restore. Pure and deterministic: `now` and `rng` (a `() => number` in
 * `[0, 1)`, the same contract `Math.random()` has) are both parameters,
 * never read from global state — so this is unit-testable without touching
 * the clock or the RNG.
 *
 * Selection (spec §12.2): the server with the OLDEST `lastDrillSuccessAt`
 * wins (a `null` — never drilled — outranks every real timestamp, however
 * old); ties broken by `serverId` ascending purely for determinism (should
 * not matter in practice — real timestamps essentially never collide to the
 * millisecond). A server with zero snapshots is not eligible at all — there
 * is nothing to restore. Returns `null` when no server is eligible.
 */
export function selectDrillTarget(
  candidates: DrillServerCandidate[],
  now: Date,
  rng: () => number,
): DrillTarget | null {
  const eligible = candidates.filter((c) => c.snapshotIds.length > 0);
  if (eligible.length === 0) return null;

  let best = eligible[0]!;
  let bestAge = drillAgeMs(now, best.lastDrillSuccessAt);
  for (const candidate of eligible.slice(1)) {
    const age = drillAgeMs(now, candidate.lastDrillSuccessAt);
    if (age > bestAge || (age === bestAge && candidate.serverId < best.serverId)) {
      best = candidate;
      bestAge = age;
    }
  }

  return {
    serverId: best.serverId,
    instance: best.instance,
    snapshotId: pickRandomNotLast(best.snapshotIds, rng),
  };
}

// ── Drill candidate aggregation (impure — builds selectDrillTarget's input) ─

const CANDIDATE_SNAPSHOTS_TIMEOUT_MS = 2 * 60_000; // a listing is cheap; mirrors backup-prune.ts's own timeout

export interface ListDrillCandidatesDeps {
  /** Injectable for tests; defaults to a real `LocalExecutor` (the panel's own host). */
  executor?: Executor;
  /** TEST-ONLY escape hatch — see backup-restic-env.ts's `resolveResticEnv` doc. */
  resticEnvOverride?: Record<string, string>;
}

/**
 * Builds `selectDrillTarget`'s candidate list from live state (stage 6 task
 * 3's scheduler tick calls this, then feeds the result straight into
 * `selectDrillTarget`): for every server with backup CONFIGURED, list its
 * repository's snapshots via restic (the same `snapshots --json --no-lock`
 * `runPrune` already uses — read-only, so it never contends with a running
 * backup for the repository lock) and look up its most recent successful
 * drill from `restore_drills`, using the exact target convention
 * `aggregateBackupHealthInput` documents (backup-health.ts): `'platform'`
 * for a local server, the server's own id for a remote one.
 *
 * A server whose listing fails (repository unreachable, restic transport
 * error) is still included, just with `snapshotIds: []` — `selectDrillTarget`
 * already treats zero snapshots as "not eligible" on its own, so this
 * function does not need its own separate exclusion logic; it only needs to
 * never THROW for one server's failure, the same non-fatal discipline
 * `runPrune`/`runDrill` themselves follow.
 */
export async function listDrillCandidates(
  db: DbClient,
  deps: ListDrillCandidatesDeps = {},
): Promise<DrillServerCandidate[]> {
  const executor = deps.executor ?? new LocalExecutor();
  const allServers = db.select().from(servers).all();
  const candidates: DrillServerCandidate[] = [];

  for (const server of allServers) {
    if (!isServerBackupConfigured(db, server.id)) continue;
    // ─── Кандидат — на каждый СЛОЙ сервера, не на сервер ──────────────────
    //
    // Прежняя версия («репозиторий один — одного кандидата достаточно, слой
    // это только метка») закрывала ROADMAP §6.16 худшим образом: снимок
    // выбирался из общего пула, а в restore_drills.target писался главный
    // слой сервера. На хосте панели прошедший drill снимка sites закрывал
    // свежесть drill'а платформы; слой, который НИ РАЗУ не восстанавливали,
    // читался как подтверждённый — а backup-health смотрит ровно на эту
    // метку. Теперь каждый слой копит свой возраст и дриллится сам, а метка
    // не может врать по построению: она следует за тегом снимка.
    for (const instance of serverBackupInstances(server)) {
      const resolved = resolveResticEnv(db, server.id, deps.resticEnvOverride);
      let snapshotIds: string[] = [];
      if (resolved.ok) {
        try {
          const result = await executor.exec(
            resticBin(),
            // --tag: пул кандидатов — только снимки СВОЕГО слоя. Заодно
            // чинит правило «никогда не самый свежий»: раньше оно применялось
            // к общему пулу, и для слоя, чей снимок не последний в
            // репозитории, drill мог взять именно его свежайший.
            ['snapshots', '--json', '--no-lock', '--tag', instanceTag(instance)],
            {
              env: resolved.env,
              cleanEnv: true,
              timeout: CANDIDATE_SNAPSHOTS_TIMEOUT_MS,
              allowNonZero: true,
            },
          );
          if (result.exitCode === 0) {
            const entries = parseResticSnapshotsJson(result.stdout);
            snapshotIds = entries
              .map((e) => e.id ?? e.short_id)
              .filter((id): id is string => Boolean(id));
          } else {
            console.warn(
              `[backup-drill-candidates] ${server.id}/${instance}: restic snapshots exited ${result.exitCode}`,
            );
          }
        } catch (err) {
          console.warn(
            `[backup-drill-candidates] ${server.id}/${instance}: failed to list snapshots: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        // Should not normally happen — isServerBackupConfigured already passed
        // — but resolveResticEnv is the source of truth for env resolution, so
        // treat a mismatch the same as a listing failure rather than throwing.
        console.warn(`[backup-drill-candidates] ${server.id}/${instance}: ${resolved.reason}`);
      }

      candidates.push({
        serverId: server.id,
        instance,
        lastDrillSuccessAt: lastSuccessfulDrillAt(db, server.id, instance),
        snapshotIds,
      });
    }
  }

  return candidates;
}

/**
 * Последний УСПЕШНЫЙ дрилл этой пары (сервер, слой) — §6.17.
 *
 * До миграции `0033` пара опознавалась ОДНОЙ свободной строкой `target` по
 * конвенции «`'platform'` для локального сервера, иначе serverId». Два сервера
 * с `is_local = 1` делили метку `platform`: дрилл одного читался как
 * подтверждение восстановимости другого, и слой, который не восстанавливали
 * никогда, показывался зелёным. Тот же класс, что BKP-F2, где здоровый
 * platform прикрывал мёртвый sites.
 *
 * Легаси-ветка обязана остаться, пока живы строки старше миграции: у них
 * `server_id IS NULL` там, где вывод был неоднозначен, и единственное, что о
 * них известно, — старая метка. Читать их всё же лучше, чем объявить всю
 * историю дриллов несуществующей и разбудить `restore_drill_stale` на каждом
 * сервере парка сразу после обновления.
 *
 * ОДНА функция на обоих читателей (`listDrillCandidates` и
 * `aggregateBackupHealthInput`) намеренно: пока их было два, они и разъезжались.
 */
export function lastSuccessfulDrillAt(
  db: DbClient,
  serverId: string,
  instance: BackupInstance,
): string | null {
  const legacyTarget = instance === 'platform' ? 'platform' : serverId;
  const row = db
    .select({ runAt: restoreDrills.runAt })
    .from(restoreDrills)
    .where(
      and(
        eq(restoreDrills.ok, true),
        or(
          and(eq(restoreDrills.serverId, serverId), eq(restoreDrills.instance, instance)),
          and(isNull(restoreDrills.serverId), eq(restoreDrills.target, legacyTarget)),
        ),
      ),
    )
    .orderBy(desc(restoreDrills.runAt))
    .limit(1)
    .get();
  return row?.runAt ?? null;
}

// ── runDrill ───────────────────────────────────────────────────────────────

const RESTORE_TIMEOUT_MS = 30 * 60_000; // a full restore can move real data; give it room

/**
 * Каталог staged-снимка платформы внутри распакованного scratch:
 * `<scratch>/var/lib/frostdeploy-backup/staging/<instance>.XXXXXX/platform`.
 * Именно там fd-snapshot оставляет свой manifest.json (см. комментарий у
 * вызова verifyManifest ниже). null — не нашли: для снимка слоя platform это
 * провал проверки, а не повод её пропустить.
 */
export function findPlatformStagingDir(
  scratchDir: string,
  agentStateDir = '/var/lib/frostdeploy-backup',
): string | null {
  const stagingRoot = join(scratchDir, agentStateDir.replace(/^\//, ''), 'staging');
  let entries: string[];
  try {
    entries = readdirSync(stagingRoot);
  } catch {
    return null;
  }
  for (const entry of entries) {
    const candidate = join(stagingRoot, entry, 'platform');
    if (existsSync(join(candidate, 'manifest.json'))) return candidate;
  }
  return null;
}

/**
 * How much DB-to-files skew (`manifest.consistency.skew_seconds`, written by
 * buildManifest — snapshot-manifest.ts) is tolerated before a platform
 * snapshot's manifest fails the drill's freshness check.
 *
 * NAMED DECISION: the plan/spec describe freshness as `latest_row_ts >=
 * snapshot_at - 48h` — a per-table "how recent is the captured data" check.
 * The actual platform manifest (snapshot-manifest.ts's SnapshotManifest) has
 * no such field: it records `db[].sha256`/`bytes`/`page_count` and a single
 * `consistency.skew_seconds` (T1-T0 across the whole snapshot), not
 * per-table row timestamps. Two things follow: (1) `verifyManifest`'s
 * sha256+size equality check (below) already subsumes "row counts in
 * tolerance" — a byte-exact match implies an EXACT row count, strictly
 * stronger than a 95% tolerance; (2) the only freshness-shaped signal this
 * manifest actually carries is `skew_seconds`, so that is what this module
 * checks instead. This is a coarser, weaker freshness check than the spec's
 * literal wording (it catches "the DB and file portions of this snapshot
 * were captured too far apart", not "the DB was stale relative to now" —
 * the latter is meaningless for a drill that deliberately picks an OLD
 * random snapshot). Closing this gap for real needs a manifest schema change
 * (a `latest_row_ts` field) — tracked as a named risk in ROADMAP.md (§6.7).
 */
const MANIFEST_SKEW_TOLERANCE_SECONDS = 6 * 60 * 60; // 6h — generous; real skew is normally seconds

const SQLITE_SUFFIXES = ['.db', '.sqlite', '.sqlite3'];

/** Recursively finds every `*.db`/`*.sqlite`/`*.sqlite3` file under `root`.
 *  Symlinks skipped. Exported for backup-restore.ts (stage 7b), which
 *  validates restored trees with the exact same discovery rules a drill uses. */
export function findSqliteFiles(root: string): string[] {
  const out: string[] = [];
  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (SQLITE_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) out.push(abs);
    }
  }
  walk(root);
  out.sort();
  return out;
}

/** Opens a SQLite file read-only and returns its `PRAGMA foreign_key_check` violation count. */
function foreignKeyViolationCount(path: string): number {
  const conn = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const rows = conn.pragma('foreign_key_check');
    return Array.isArray(rows) ? rows.length : 0;
  } finally {
    conn.close();
  }
}

/**
 * Сколько данные снимка могут отставать от самого снимка (§6.7).
 *
 * Спека §12.2 называет 48 часов, и цифра не произвольна: панель с настроенными
 * бэкапами пишет строку `jobs` КАЖДЫЕ сутки (суточный планировщик), плюс
 * `backup_runs` на каждый прогон. Сутки без единой новой строки в `data.db` —
 * уже странность; двое — это не «тихая неделя», а признак того, что снят не
 * тот файл. Именно этот класс и стрелял в BKP-F9: снимок был, был зелёным и
 * не содержал актуальных данных.
 */
const MANIFEST_STALENESS_TOLERANCE_MS = 48 * 60 * 60 * 1000;

/**
 * Проверка СВЕЖЕСТИ снимка платформы по `latest_row_ts` (§6.7) — или `null`,
 * когда придраться не к чему.
 *
 * Чем это отличается от соседней проверки `skew_seconds`: та измеряет T1−T0
 * ВНУТРИ одного снятия, то есть отвечает «согласован ли снимок сам с собой», и
 * одинаково зелена и для сегодняшней базы, и для копии, застрявшей на
 * позапрошлом году. Здесь сравниваются две отметки САМОГО снимка — когда его
 * сняли и чем самым свежим он при этом располагал.
 *
 * Сравнение внутреннее, а не с `now`, и это принципиально: дрилл нарочно берёт
 * СЛУЧАЙНЫЙ, заведомо не последний снимок, поэтому «сколько ему дней» ничего
 * не говорит о его качестве.
 *
 * Две стороны, обе настоящие:
 *   * данные СТАРШЕ снимка больше чем на допуск — снят не тот файл;
 *   * данные ИЗ БУДУЩЕГО относительно снимка — часы хоста уехали, и всякое
 *     рассуждение о времени в этом снимке (включая ретенцию) неверно.
 *
 * Манифест версии 1 не знал о поле вовсе — там проверять нечего, и молчание
 * честнее выдуманного вердикта.
 */
export function checkManifestFreshness(manifest: {
  manifest_version?: number;
  snapshot_at?: string;
  consistency?: { latest_row_ts?: string | null };
}): string | null {
  if ((manifest.manifest_version ?? 1) < 2) return null;
  const latest = manifest.consistency?.latest_row_ts;
  if (typeof latest !== 'string' || manifest.snapshot_at === undefined) return null;
  const latestMs = Date.parse(latest);
  const snapshotMs = Date.parse(manifest.snapshot_at);
  if (Number.isNaN(latestMs) || Number.isNaN(snapshotMs)) return null;

  const behindMs = snapshotMs - latestMs;
  if (behindMs > MANIFEST_STALENESS_TOLERANCE_MS) {
    const hours = Math.round(behindMs / 3_600_000);
    return (
      `в снимке нет ни одной строки свежее ${latest} — это ${hours} ч до момента снятия ` +
      `(${manifest.snapshot_at}), допуск ${MANIFEST_STALENESS_TOLERANCE_MS / 3_600_000} ч. ` +
      'Похоже, снят не тот файл базы: панель с настроенными бэкапами пишет строки каждые сутки'
    );
  }
  if (-behindMs > MANIFEST_SKEW_TOLERANCE_SECONDS * 1000) {
    return (
      `в снимке есть строки ИЗ БУДУЩЕГО относительно него самого: самая свежая ${latest} ` +
      `против времени снятия ${manifest.snapshot_at} — часы хоста разошлись`
    );
  }
  return null;
}

export interface RunDrillDeps {
  db: DbClient;
  /** Injectable for tests; defaults to a real `LocalExecutor` (the panel's own host). */
  executor?: Executor;
  /** Injectable for deterministic tests; defaults to `new Date()`. */
  now?: () => Date;
  /** TEST-ONLY escape hatch — see backup-restic-env.ts's `resolveResticEnv` doc. */
  resticEnvOverride?: Record<string, string>;
  /**
   * Каталог состояния агента, под которым в снимке лежит `staging/` (§6.17).
   * На живом хосте он фиксирован; инъекция нужна e2e-тесту, чтобы построить
   * настоящий снимок с настоящей раскладкой во временном каталоге.
   */
  agentStateDir?: string;
}

/** Фиксированный каталог состояния агента — scripts/fd-backup's STATE_DIR. */
const AGENT_STATE_DIR = '/var/lib/frostdeploy-backup';

/**
 * Что распаковывать из снимка ради дрилла (§6.17).
 *
 * Раньше дрилл звал `restic restore` БЕЗ `--include` — то есть тащил снимок
 * ЦЕЛИКОМ. Для слоя `sites` это весь `sites_root`: загрузки, картинки,
 * пользовательские файлы всех проектов сервера, — и всё это ложится
 * РАСШИФРОВАННЫМ на диск панели, каждую ночь, ради проверки нескольких
 * файлов баз. Цена в трафике и в объёме plaintext'а на чужой стороне была
 * ни за что.
 *
 * Дрилл проверяет ровно содержимое `staging/`: staged-копии баз (`VACUUM
 * INTO`, они и есть авторитетные — живые `.db` из снимка исключены агентом),
 * дампы Postgres и манифест. `staging/` попадает в снимок ВСЕГДА
 * (`INCLUDE_ARGS+=("${STAGING}")` в scripts/fd-backup), для обоих слоёв.
 *
 * Что при этом перестаёт проверяться: живой байт-в-байт `.db`, который агент
 * оставляет в снимке в ветках `immutable`/`failed`. В ветке `immutable`
 * staged-копия рядом всё равно есть и проверяется; в ветке `failed` агент уже
 * сказал о проблеме в своём отчёте (`DB_FAILED_JSON`) — вердикт дрилла по
 * заведомо рваной копии добавлял бы шум, а не сигнал.
 *
 * Слой platform не сужается ОТДЕЛЬНО только потому, что там `staging/` и есть
 * почти весь снимок; правило одно на оба слоя, чтобы не заводить второе.
 */
export function drillIncludeArgs(agentStateDir: string): string[] {
  return ['--include', `${agentStateDir.replace(/\/$/, '')}/staging`];
}

export interface RunDrillInput {
  serverId: string;
  instance: BackupInstance;
  snapshotId: string;
}

export interface RunDrillResult {
  ok: boolean;
  /** Wall-clock seconds for the whole operation (restore + validation), rounded. */
  rtoSeconds: number;
  stageFailed: string | null;
  details: string | null;
}

// ── Concurrency guard ───────────────────────────────────────────────────
//
// One drill at a time, in-process. The panel is a single Node process, and
// the scheduler tick (stage 6 task 3, not yet written) plus a manual "run a
// drill now" API route (same convention as backup-prune.ts's coexisting
// weekly tick + `POST /servers/:id/prune` — see backup-scheduler.ts:178-186
// acknowledging that overlap directly) are expected to share this same
// event loop and CAN be invoked concurrently once task 3 wires them up.
//
// Without this guard, a second concurrent `runDrill` would run
// `sweepOrphanedScratch` — or, worse, reach its OWN `finally`'s `rmSync` —
// while the first drill's `restic restore` is still writing into THAT
// drill's scratch directory. This is not a repository-lock collision
// (`--retry-lock=10m` already covers that); it is a plain `rmSync` racing a
// live restore on the filesystem, which `sweepOrphanedScratch`'s own
// "drills are sequential" assumption depends on being true. This module-level
// flag is what actually MAKES that assumption true, rather than merely
// asserting it.
//
// A bare boolean is sufficient (no mutex library needed): the check, the
// set, and the release are all synchronous with no `await` in between, so
// no other `runDrill` call can ever observe a half-updated state — Node's
// single-threaded event loop guarantees the check-then-set below is atomic
// in practice.
let drillInFlight = false;

/**
 * Runs one restore drill: sweep any orphaned scratch left by a previous
 * crashed run (`sweepOrphanedScratch`), restore `snapshotId` into a fresh
 * scratch directory with the panel's own restic, validate every SQLite
 * database found in it, measure RTO, remove ITS OWN scratch directory on
 * every in-process outcome (`finally`), and record the outcome in
 * `restore_drills` — see `scratchRootDir`'s doc for exactly what "removed"
 * does and does not cover (in-process finally vs. crash recovery on the
 * next run).
 *
 * Refuses immediately (no sweep, no scratch, no restic call) when another
 * drill is already in flight in this process — see the concurrency-guard
 * comment above `drillInFlight`. This is the ONE other case besides
 * NOT-CONFIGURED that does not write a `restore_drills` row: no attempt was
 * made, there is nothing to record.
 *
 * Never throws for an expected failure (not configured, already in
 * progress, restore fails, validation fails, an unexpected exception
 * mid-drill) — mirrors `runPrune`'s discipline: a drill failure is exactly
 * the signal `evaluateBackupHealth`'s `restore_drill_stale` alert is built
 * to surface, not a reason to crash the scheduler that called this. The one
 * exception is a caller bug (unknown `serverId`), which throws the same way
 * `runPrune` does for the same reason.
 *
 * NOT-CONFIGURED is the other case that does NOT write a `restore_drills`
 * row (mirrors `runPrune`'s `notConfigured` — no restore was ever
 * attempted, so there is nothing to record as a drill outcome;
 * `evaluateBackupHealth` already excludes unconfigured servers from every
 * check, see `aggregateBackupHealthInput`'s `isServerBackupConfigured`
 * filter).
 */
export async function runDrill(deps: RunDrillDeps, input: RunDrillInput): Promise<RunDrillResult> {
  const label = `${input.serverId}/${input.instance}`;
  if (drillInFlight) {
    console.warn(
      `[backup-drill] ${label}: refused — another drill is already in progress in this process`,
    );
    return {
      ok: false,
      rtoSeconds: 0,
      stageFailed: 'already_in_progress',
      details: 'a restore drill is already running in this process',
    };
  }
  drillInFlight = true;
  try {
    return await runDrillOnce(deps, input, label);
  } finally {
    drillInFlight = false;
  }
}

/** The actual drill body, guaranteed by `runDrill` above to never run concurrently with itself. */
async function runDrillOnce(
  deps: RunDrillDeps,
  input: RunDrillInput,
  label: string,
): Promise<RunDrillResult> {
  const { db } = deps;
  const executor = deps.executor ?? new LocalExecutor();
  const nowFn = deps.now ?? (() => new Date());
  const agentStateDir = deps.agentStateDir ?? AGENT_STATE_DIR;

  const server = db.select().from(servers).where(eq(servers.id, input.serverId)).get();
  if (!server) {
    throw new Error(`Server ${input.serverId} not found`);
  }

  const resolved = resolveResticEnv(db, input.serverId, deps.resticEnvOverride);
  if (!resolved.ok) {
    console.warn(`[backup-drill] ${label}: ${resolved.reason} — skipping`);
    return { ok: false, rtoSeconds: 0, stageFailed: 'not_configured', details: resolved.reason };
  }
  const env = resolved.env;
  // Same discipline as runPrune: allowNonZero:true means restic's own
  // stdout/stderr comes back UNREDACTED from spawnCollect, and this
  // function's only outlets for that text (console, the DB row, the
  // eventual API response) must never leak the S3/repository secrets.
  const redact = redactValues(Object.values(env));

  const runAt = nowFn();
  const t0 = Date.now();
  let scratchDir: string | null = null;
  let ok = true;
  let stageFailed: string | null = null;
  let details: string | null = null;

  try {
    mkdirSync(scratchRootDir(), { recursive: true });
    // Crash recovery FIRST, before this run creates its own scratch
    // directory below — see scratchRootDir's doc, "CRASH RECOVERY". Nothing
    // this run owns exists yet, so anything found here is unambiguously
    // someone else's leftover.
    sweepOrphanedScratch(scratchRootDir());
    scratchDir = mkdtempSync(join(scratchRootDir(), SCRATCH_PREFIX));

    const restoreResult = await executor.exec(
      resticBin(),
      [
        'restore',
        input.snapshotId,
        '--target',
        scratchDir,
        ...drillIncludeArgs(agentStateDir),
        '--retry-lock=10m',
      ],
      { env, cleanEnv: true, timeout: RESTORE_TIMEOUT_MS, allowNonZero: true },
    );
    if (restoreResult.exitCode !== 0) {
      ok = false;
      stageFailed = 'restic_restore';
      details = redact(
        `restic restore exited ${restoreResult.exitCode}: ${restoreResult.stderr || restoreResult.stdout}`.trim(),
      );
    } else if (!existsSync(join(scratchDir, agentStateDir.replace(/^\//, ''), 'staging'))) {
      // Сужение включает `staging/`, а он есть в КАЖДОМ снимке агента. Пусто —
      // значит распаковали не то и проверять нечего: молча зелёный дрилл на
      // пустом каталоге хуже, чем отсутствие дрилла (§6.17).
      ok = false;
      stageFailed = 'nothing_matched';
      details = `snapshot ${input.snapshotId} has nothing under ${agentStateDir}/staging`;
    } else {
      for (const dbFile of findSqliteFiles(scratchDir)) {
        const verdict = validateSqliteFile(dbFile);
        if (!verdict.ok) {
          ok = false;
          stageFailed = 'sqlite_validate';
          details = `${relative(scratchDir, dbFile)}: ${verdict.reason}`;
          break;
        }
        const violations = foreignKeyViolationCount(dbFile);
        if (violations > 0) {
          ok = false;
          stageFailed = 'foreign_key_check';
          details = `${relative(scratchDir, dbFile)}: ${violations} violation(s)`;
          break;
        }
      }

      if (ok) {
        // ─── Где на самом деле лежит манифест (аудит слоёв 2026-08-17) ────
        //
        // `restic restore --target` воспроизводит АБСОЛЮТНЫЕ пути снимка под
        // target — это уже знает backup-restore.ts, строящий те же join'ы.
        // Прежний `join(scratchDir, 'manifest.json')` не существовал НИ ДЛЯ
        // ОДНОГО снимка, поэтому и sha256-сверка, и единственная проверка
        // свежести молча пропускались всегда — drill был вдвое слабее, чем
        // заявлял. Манифест fd-snapshot (единственный, чью схему понимает
        // verifyManifest) лежит в staging/<x>/platform/ и существует ТОЛЬКО
        // для слоя platform; ветка по слою обязательна — рядом, уровнем выше,
        // лежит shell-манифест агента другой схемы, и «найти любой
        // manifest.json» валило бы sha256_mismatch на каждом снимке.
        if (input.instance === 'platform') {
          const platformStaging = findPlatformStagingDir(scratchDir, agentStateDir);
          if (platformStaging === null) {
            ok = false;
            stageFailed = 'sha256_mismatch';
            details = 'platform snapshot has no staging/<x>/platform/manifest.json to verify';
          } else {
            const verify = await verifyManifest(platformStaging);
            if (!verify.ok) {
              ok = false;
              stageFailed = 'sha256_mismatch';
              details = verify.reason;
            } else {
              const manifest = JSON.parse(
                readFileSync(join(platformStaging, 'manifest.json'), 'utf8'),
              ) as {
                manifest_version?: number;
                snapshot_at?: string;
                consistency?: { skew_seconds?: number; latest_row_ts?: string | null };
              };
              const skew = manifest.consistency?.skew_seconds;
              if (typeof skew === 'number' && skew > MANIFEST_SKEW_TOLERANCE_SECONDS) {
                ok = false;
                stageFailed = 'freshness';
                details = `manifest consistency skew ${skew}s exceeds ${MANIFEST_SKEW_TOLERANCE_SECONDS}s tolerance`;
              } else {
                const verdict = checkManifestFreshness(manifest);
                if (verdict !== null) {
                  ok = false;
                  stageFailed = 'freshness';
                  details = verdict;
                }
              }
            }
          }
        }
      }
    }
  } catch (err) {
    ok = false;
    stageFailed = stageFailed ?? 'unexpected_error';
    details = redact(err instanceof Error ? err.message : String(err));
  } finally {
    // On every IN-PROCESS outcome (success, validation failure, or the
    // catch above) — see scratchRootDir's doc for why an unencrypted
    // scratch directory must never survive this function, and for the
    // separate crash-recovery path (sweepOrphanedScratch, called at the top
    // of this function) that covers the one case this finally cannot: the
    // process itself dying before it gets to run.
    if (scratchDir) {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  }

  const rtoSeconds = Math.round((Date.now() - t0) / 1000);
  // Легаси-метка пишется по-прежнему: панель, откаченная на пред-волновую
  // версию, читает только её, и строка без `target` стала бы для той версии
  // невидимой (тот же принцип, что у owner-тени в user-service.ts).
  const target = input.instance === 'platform' ? 'platform' : input.serverId;

  db.insert(restoreDrills)
    .values({
      target,
      serverId: input.serverId,
      instance: input.instance,
      runAt: runAt.toISOString(),
      snapshotId: input.snapshotId,
      ok,
      rtoSeconds,
      stageFailed,
      details,
    })
    .run();

  if (ok) {
    console.log(`[backup-drill] ${label}: ok, rto=${rtoSeconds}s, snapshot=${input.snapshotId}`);
  } else {
    console.error(
      `[backup-drill] ${label}: FAILED at ${stageFailed} (snapshot=${input.snapshotId}): ${details}`,
    );
  }

  return { ok, rtoSeconds, stageFailed, details };
}

// ── runCheck ────────────────────────────────────────────────────────────

/**
 * Deterministic `n/t` subset form (spec §12.2): full repository coverage
 * across 7 weekly runs (1/7 of the data each time), never a percentage — a
 * percentage does not guarantee coverage the way a fixed fraction with a
 * fixed period does.
 */
export const CHECK_READ_DATA_SUBSET = '1/7';
const CHECK_TIMEOUT_MS = 30 * 60_000; // reads real data (1/7 of it); give it room

export interface RunCheckDeps {
  db: DbClient;
  executor?: Executor;
  resticEnvOverride?: Record<string, string>;
}

export interface RunCheckInput {
  serverId: string;
  instance: BackupInstance;
}

export interface RunCheckResult {
  ok: boolean;
  error: string | null;
}

/**
 * Runs `restic check --read-data-subset=1/7 --retry-lock=10m` for one
 * server's repository. Spec §12.2 explicitly rejects a full `check
 * --read-data` on any cadence shorter than "effectively never" — it costs as
 * much as the storage itself. Never fatal: a check failure is logged and
 * returned, not thrown (mirrors `runPrune`/`runDrill`) — the weekly window
 * that failed is not the only chance, next week's retries.
 */
export async function runCheck(deps: RunCheckDeps, input: RunCheckInput): Promise<RunCheckResult> {
  const { db } = deps;
  const executor = deps.executor ?? new LocalExecutor();
  const label = `${input.serverId}/${input.instance}`;

  const server = db.select().from(servers).where(eq(servers.id, input.serverId)).get();
  if (!server) {
    throw new Error(`Server ${input.serverId} not found`);
  }

  const resolved = resolveResticEnv(db, input.serverId, deps.resticEnvOverride);
  if (!resolved.ok) {
    console.warn(`[backup-check] ${label}: ${resolved.reason} — skipping`);
    return { ok: false, error: resolved.reason };
  }
  const redact = redactValues(Object.values(resolved.env));

  try {
    const result = await executor.exec(
      resticBin(),
      ['check', `--read-data-subset=${CHECK_READ_DATA_SUBSET}`, '--retry-lock=10m'],
      { env: resolved.env, cleanEnv: true, timeout: CHECK_TIMEOUT_MS, allowNonZero: true },
    );
    if (result.exitCode !== 0) {
      const error = redact(
        `restic check exited ${result.exitCode}: ${result.stderr || result.stdout}`.trim(),
      );
      console.error(`[backup-check] ${label}: ${error}`);
      return { ok: false, error };
    }
    console.log(`[backup-check] ${label}: ok (--read-data-subset=${CHECK_READ_DATA_SUBSET})`);
    return { ok: true, error: null };
  } catch (err) {
    const error = redact(err instanceof Error ? err.message : String(err));
    console.error(`[backup-check] ${label}: failed: ${error}`);
    return { ok: false, error };
  }
}
