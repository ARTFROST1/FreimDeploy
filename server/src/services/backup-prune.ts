import { and, eq, isNotNull } from 'drizzle-orm';
import { backupRuns, servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Executor } from '../lib/executor/types.js';
import { LocalExecutor } from '../lib/executor/local.js';
import { redactValues } from '../lib/executor/spawn.js';
import {
  planForget,
  DEFAULT_RETENTION,
  type RetentionPolicy,
  type SnapshotMeta,
} from './backup-retention.js';
import {
  resticBin,
  resolveResticEnv,
  parseResticSnapshotsJson,
  instanceTag,
  type ResticSnapshotEntry,
} from './backup-restic-env.js';
import type { BackupInstance } from './backup-provision.js';

/**
 * Stage 5 task 2 (docs/superpowers/plans/2026-08-15-backups-stage5-retention.md):
 * runs `restic forget --prune` over the keep-set `planForget` (backup-retention.ts)
 * computes, FROM THE PANEL.
 *
 * NAMED DECISION — where forget executes (option B from the plan, chosen and
 * implemented here): the panel connects to a server's S3 bucket DIRECTLY from
 * its own host, using its own copy of the restic binary
 * (/usr/local/lib/frostdeploy/restic — platform-instance provisioning, stage 3
 * — installs this on the panel's own host too, because the panel's own server
 * row is itself a `servers` entry hardened the same way every client server
 * is) and the FULL S3 credentials + repository password it already holds in
 * `settings` (repo password: backup-provision.ts's `repoPasswordSettingKey`,
 * generated at provisioning time and never sent anywhere else; S3 creds:
 * `getServerS3Creds`, ADDED by this same stage-5 task — see that function's
 * doc comment for exactly what gap this closes). Nothing runs over SSH here;
 * the client server is never contacted, and the client server's own restic
 * key (the one the AGENT uses, scripts/fd-backup) never needs delete rights
 * at all — see spec §6.3.
 *
 * Why this is safe to do TODAY, and what changes later: the S3 credentials in
 * play right now are the SAME "provision creds" entered once in the
 * provisioning form (routes/backups.ts POST /servers/:id/provision) — full,
 * delete-capable IAM credentials, not yet split into an agent-scoped
 * (append-only, Deny DeleteObject) key and a panel-scoped (full) key. Spec
 * §6.3 describes that split as the eventual state, applied BY THE OWNER by
 * hand (tracked as stage-9 follow-up in the ROADMAP) — the agent's own restic
 * invocations (scripts/fd-backup) never read this stored copy at all, so
 * splitting the keys later needs no code change here: this module keeps
 * reading whatever `getServerS3Creds` returns, and the day the owner rotates
 * the agent's live key to an append-only one, THIS code path is completely
 * unaffected because it never touched that key to begin with.
 *
 * `runPrune` does NOT trust `planForget`'s output blindly for the most
 * destructive failure mode. `planForget` documents its own edge case (see
 * backup-retention.ts's module doc, "EDGE CASE — no successful snapshot at
 * all"): if every snapshot it is given happens to be `ok=false`, it returns
 * `forget = <every id>` — a deliberate, literal reading of the policy that
 * `planForget` itself refuses to second-guess. Turned into a REAL
 * `restic forget --prune`, that would erase an entire repository's history in
 * one call. The guard below is independent of `planForget`'s own logic (it
 * re-derives "would this remove everything" from the raw snapshot count, not
 * from trusting `keep.length`) precisely so a future change to `planForget`
 * cannot silently disable it.
 */

const SNAPSHOTS_TIMEOUT_MS = 2 * 60_000; // listing is cheap; no reason to wait long
const FORGET_TIMEOUT_MS = 20 * 60_000; // `--prune` repacks data; large repos are slow

/**
 * Joins restic's own snapshot listing with `backup_runs` to build the
 * `SnapshotMeta[]` `planForget` needs — per the stage-5 plan (Задача 2, step
 * 1): a snapshot with a matching `backup_runs` row gets that row's
 * `predeploy`/`ok`; a snapshot restic reports that has NO matching row (never
 * recorded — e.g. an install migrated from before `backup_runs.predeploy`
 * existed, or a snapshot taken by some other means) is treated as
 * `predeploy=false, ok=true` — "ok by restic-fact": if restic has a real
 * snapshot for it, the underlying data is not missing or corrupt, whatever
 * FrostDeploy's own bookkeeping does or doesn't know about it.
 *
 * When more than one `backup_runs` row shares a `snapshotId` (should not
 * happen — each successful run writes exactly one row with exactly one
 * snapshot id — but rows are append-only and nothing enforces uniqueness at
 * the DB level), the MOST PROTECTIVE reading wins: `predeploy`/`ok` become
 * true if ANY matching row says so. Understating protection here is the one
 * mistake this join must never make.
 */
function buildSnapshotMetas(
  db: DbClient,
  serverId: string,
  instance: BackupInstance,
  entries: ResticSnapshotEntry[],
): SnapshotMeta[] {
  // Фильтр по слою — вторая линия к тегам restic (BKP-F12): `entries` уже
  // отфильтрованы, но join по одному serverId будущий вызов на
  // нефильтрованном списке молча снабдил бы ok/predeploy из смеси слоёв.
  // Модуль с единственной необратимой операцией не имеет права на «сейчас
  // безопасно, потому что id уникальны».
  const runs = db
    .select({
      snapshotId: backupRuns.snapshotId,
      predeploy: backupRuns.predeploy,
      ok: backupRuns.ok,
    })
    .from(backupRuns)
    .where(
      and(
        eq(backupRuns.serverId, serverId),
        eq(backupRuns.instance, instance),
        isNotNull(backupRuns.snapshotId),
      ),
    )
    .all();

  const bySnapshotId = new Map<string, { predeploy: boolean; ok: boolean }>();
  for (const run of runs) {
    if (!run.snapshotId) continue;
    const existing = bySnapshotId.get(run.snapshotId);
    bySnapshotId.set(run.snapshotId, {
      predeploy: (existing?.predeploy ?? false) || run.predeploy,
      ok: (existing?.ok ?? false) || run.ok,
    });
  }

  const metas: SnapshotMeta[] = [];
  for (const entry of entries) {
    const id = entry.id ?? entry.short_id;
    if (!id || !entry.time) continue; // no stable identity/time — cannot be forgotten safely
    const match = bySnapshotId.get(id);
    metas.push({
      id,
      time: entry.time,
      predeploy: match?.predeploy ?? false,
      ok: match?.ok ?? true,
    });
  }
  return metas;
}

export interface RunPruneDeps {
  db: DbClient;
  /** Injectable for tests; defaults to a real `LocalExecutor` (the panel's own host). */
  executor?: Executor;
  policy?: RetentionPolicy;
  /** Injectable for deterministic tests; defaults to `new Date()`. */
  now?: () => Date;
  /**
   * TEST-ONLY escape hatch: skip resolving the repo password/S3 creds from
   * `settings` entirely and use this restic env directly. Production code
   * never sets this — it always goes through `getServerS3Creds` +
   * `repoPasswordSettingKey` so the S3 backend (spec §6.1) stays the only
   * repository shape `runPrune` ever points at in real use. It exists purely
   * so `backup-prune.e2e.test.ts` can run the REAL restic binary against a
   * LOCAL disk repository (no network, no S3 — same spirit as
   * scripts/__tests__/backup-restic.e2e.test.ts) while still exercising the
   * real listing → planForget → forget code path, not a re-implementation of
   * it.
   */
  resticEnvOverride?: Record<string, string>;
}

export interface RunPruneInput {
  serverId: string;
  instance: BackupInstance;
}

export interface RunPruneResult {
  ok: boolean;
  /** True when the MANDATORY safety net (see module doc) refused to run forget at all. */
  refused: boolean;
  reason?: string;
  keptCount: number;
  forgottenCount: number;
  error: string | null;
}

function notConfigured(reason: string): RunPruneResult {
  return { ok: false, refused: false, reason, keptCount: 0, forgottenCount: 0, error: reason };
}

/**
 * Runs one prune pass for one server's repository. Never throws for an
 * expected failure (missing config, S3/restic transport error, restic itself
 * failing, the mandatory safety net refusing) — spec §7 and the stage-5 plan
 * both say a prune failure must never be fatal, because the weekly window
 * that failed is not the panel's only chance: the next one retries. The one
 * exception is a caller bug (`serverId` that does not exist), which throws
 * the same way `backup-orchestrator.ts`'s `performBackupRun` does for the
 * same reason.
 */
export async function runPrune(deps: RunPruneDeps, input: RunPruneInput): Promise<RunPruneResult> {
  const { db } = deps;
  const executor = deps.executor ?? new LocalExecutor();
  const policy = deps.policy ?? DEFAULT_RETENTION;
  const now = (deps.now ?? (() => new Date()))();
  const label = `${input.serverId}/${input.instance}`;

  const server = db.select().from(servers).where(eq(servers.id, input.serverId)).get();
  if (!server) {
    throw new Error(`Server ${input.serverId} not found`);
  }

  const resolved = resolveResticEnv(db, input.serverId, deps.resticEnvOverride);
  if (!resolved.ok) {
    console.warn(`[backup-prune] ${label}: ${resolved.reason} — skipping`);
    return notConfigured(resolved.reason);
  }
  const env = resolved.env;

  // Every error string below embeds raw restic stdout/stderr (allowNonZero:
  // true means spawnCollect returns those buffers verbatim, unredacted — see
  // spawn.ts's own comment on why: callers that PARSE output need exact
  // bytes). This function's callers do not parse it, they only log/return it,
  // so it must go through the same value-specific redaction the rest of the
  // codebase applies around a live secret (deploy-pipeline.ts's env-var
  // redact, guest-pipeline.ts's) before it reaches `console.error` or the
  // JSON response of `POST /servers/:id/prune` — AWS credentials and the
  // repository password are exactly the kind of secret AUDIT C-4 was about.
  const redact = redactValues(Object.values(env));

  let entries: ResticSnapshotEntry[];
  try {
    // --no-lock: a read-only listing has no business fighting the nightly
    // backup (or another prune) for the repository lock.
    // ─── Только СВОЙ слой (BKP-F12) ──────────────────────────────────────
    //
    // Репозиторий ОДИН на сервер, слоёв в нём два, различаются тегом
    // `instance:` (backup-provision.ts). Листинг без фильтра означал, что
    // prone для одного инстанса видит снимки другого как один пул: GFS-бакеты
    // считаются по смеси, «оставить последний успешный» смотрит на чужие
    // строки, и страховка «не удалить всё» довольствуется тем, что в
    // репозитории хоть что-то осталось — пусть и чужое.
    //
    // Живой прогон 2026-08-17: `kept 2, forgot 5` для инстанса platform
    // удалил его собственный снимок, снятый минутой раньше, и оставил два
    // снимка sites. То есть панель уничтожила бэкап, который сама только что
    // сделала, и отчиталась об успехе.
    const listResult = await executor.exec(
      resticBin(),
      ['snapshots', '--json', '--no-lock', '--tag', instanceTag(input.instance)],
      {
        env,
        cleanEnv: true,
        timeout: SNAPSHOTS_TIMEOUT_MS,
        allowNonZero: true,
      },
    );
    if (listResult.exitCode !== 0) {
      const error = redact(
        `restic snapshots exited ${listResult.exitCode}: ${listResult.stderr || listResult.stdout}`.trim(),
      );
      console.error(`[backup-prune] ${label}: ${error}`);
      return { ok: false, refused: false, keptCount: 0, forgottenCount: 0, error };
    }
    entries = parseResticSnapshotsJson(listResult.stdout);
  } catch (err) {
    const error = redact(err instanceof Error ? err.message : String(err));
    console.error(`[backup-prune] ${label}: failed to list snapshots: ${error}`);
    return { ok: false, refused: false, keptCount: 0, forgottenCount: 0, error };
  }

  // Вторая, НЕЗАВИСИМАЯ проверка принадлежности — та же дисциплина, что у
  // страховки ниже: не доверять одному механизму там, где ошибка означает
  // удаление чужого бэкапа. Фильтр в аргументах restic и этот фильтр должны
  // ошибиться ОБА, чтобы снимок соседнего слоя попал под forget.
  //
  // Снимок без тегов не трогаем вовсе: атрибутировать его нельзя, а «удалить
  // то, чего не смог опознать» — не то поведение, которое хочется в модуле,
  // единственная операция которого необратима.
  const ownTag = instanceTag(input.instance);
  const foreign = entries.filter((e) => !(e.tags ?? []).includes(ownTag));
  if (foreign.length > 0) {
    console.warn(
      `[backup-prune] ${label}: ${foreign.length} снимок(ов) не помечены ${ownTag} — не трогаю`,
    );
  }
  entries = entries.filter((e) => (e.tags ?? []).includes(ownTag));

  const snapshotMetas = buildSnapshotMetas(db, input.serverId, input.instance, entries);
  const { keep, forget } = planForget(snapshotMetas, now, policy);

  // ── MANDATORY SAFETY NET ──────────────────────────────────────────────
  // Independent of planForget: re-derived from the raw counts restic and this
  // function itself observed, not from trusting `keep`/`forget`'s own
  // bookkeeping. Covers BOTH framings the plan calls out as the same
  // invariant viewed from two angles — "the plan removes every snapshot" and
  // "the repository would end up with zero snapshots" are the same condition
  // whenever there was at least one snapshot to begin with, since `forget`
  // only ever contains ids drawn from `snapshotMetas`.
  const remainingAfterForget = snapshotMetas.length - forget.length;
  if (snapshotMetas.length > 0 && remainingAfterForget <= 0) {
    const reason = `prune would remove every snapshot (${forget.length}/${snapshotMetas.length}) — refusing`;
    console.error(`[backup-prune] ${label}: ${reason}`);
    return {
      ok: false,
      refused: true,
      reason,
      keptCount: keep.length,
      forgottenCount: 0,
      error: null,
    };
  }

  if (forget.length === 0) {
    console.log(`[backup-prune] ${label}: nothing to forget (${keep.length} snapshot(s) kept)`);
    return { ok: true, refused: false, keptCount: keep.length, forgottenCount: 0, error: null };
  }

  try {
    // Explicit ids, never restic's own --keep-* policy flags: planForget's
    // combined policy (GFS + predeploy grace + last-success) is the sole
    // authority on what survives — see backup-retention.ts's module doc for
    // why restic's own policy language cannot express that on its own.
    const forgetResult = await executor.exec(
      resticBin(),
      ['forget', ...forget, '--prune', '--retry-lock=10m'],
      { env, cleanEnv: true, timeout: FORGET_TIMEOUT_MS, allowNonZero: true },
    );
    if (forgetResult.exitCode !== 0) {
      const error = redact(
        `restic forget --prune exited ${forgetResult.exitCode}: ${forgetResult.stderr || forgetResult.stdout}`.trim(),
      );
      console.error(`[backup-prune] ${label}: ${error}`);
      return { ok: false, refused: false, keptCount: keep.length, forgottenCount: 0, error };
    }
  } catch (err) {
    const error = redact(err instanceof Error ? err.message : String(err));
    console.error(`[backup-prune] ${label}: forget --prune failed: ${error}`);
    return { ok: false, refused: false, keptCount: keep.length, forgottenCount: 0, error };
  }

  console.log(`[backup-prune] ${label}: kept ${keep.length}, forgot ${forget.length}`);
  return {
    ok: true,
    refused: false,
    keptCount: keep.length,
    forgottenCount: forget.length,
    error: null,
  };
}
