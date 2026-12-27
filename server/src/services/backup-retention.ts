/**
 * GFS (grandfather-father-son) retention planning for restic snapshots —
 * stage 5 task 1 of docs/superpowers/plans/2026-08-15-backups-stage5-retention.md,
 * spec §7.
 *
 * This is a PURE function over synthetic snapshot metadata: no restic call,
 * no DB, no filesystem. Task 2 (backup-prune.ts) is the only caller that
 * touches a real repository — it lists real snapshots, joins `backup_runs`
 * for `predeploy`/`ok`, calls `planForget` here, and passes the resulting
 * `forget` ids to `restic forget <ids> --prune`. Deciding the keep-set
 * ourselves (rather than trusting restic's own `--keep-daily/monthly/yearly`
 * policy flags at forget time) is deliberate: restic has no concept of our
 * `predeploy` flag or of a backup run that created a snapshot but was later
 * marked `ok=false`, so the two FrostDeploy-specific protections in this
 * module (last-success, predeploy-within-N-days) would not be expressible
 * as restic policy flags at all. Explicit ids make the combined policy
 * authoritative and testable without a live restic binary.
 *
 * Rule order (all three are additive — a snapshot survives if it matches
 * ANY rule; the ordering below is the order they are documented/applied in
 * code, not a priority chain):
 *
 *   1. `keepLatest` (Cloudron's rule): the single most recent snapshot with
 *      `ok === true` is kept UNCONDITIONALLY, even against a zeroed-out
 *      policy. Protects against "N garbage snapshots pushed the entire
 *      history out of the retention window".
 *   2. `predeploy` snapshots younger than `policy.predeployKeepDays` are
 *      kept regardless of `ok` — a predeploy snapshot exists specifically so
 *      a botched deploy can be rolled back, and whether the run's own
 *      bookkeeping later got marked `ok=false` (e.g. a manifest step failing
 *      after restic already committed the snapshot) does not make the
 *      underlying data any less useful as a rollback target. This mirrors
 *      spec §7's `--keep-within 21d`, computed on real elapsed duration, not
 *      calendar days — see the boundary note below.
 *   3. GFS bucketing (`keepDaily`/`keepMonthly`/`keepYearly`), restricted to
 *      `ok === true` snapshots. A snapshot that restic created but that
 *      FrostDeploy later flagged as not-ok should never become "the"
 *      representative for its calendar day/month/year — that would silently
 *      keep a known-bad snapshot while discarding a good one from the same
 *      bucket. This filter is a deliberate reading beyond the literal plan
 *      text (which does not mention `ok` for this rule) — the plan invites
 *      resolving exactly this kind of ambiguity and documenting the choice.
 *
 * Everything not kept by 1–3 is forgotten. `keep`/`forget` partition the
 * full input id set (order preserved from the input array); a snapshot with
 * an unparseable `time` cannot participate in any of the three rules (see
 * below) and therefore always ends up in `forget`.
 *
 * EDGE CASE — no successful snapshot at all: if every snapshot has
 * `ok === false` (and none is a recent `predeploy`), this function returns
 * `{ keep: [], forget: <all ids> }` — nothing is protected, not even the
 * most recent snapshot. This is a deliberate consequence of rules 1 and 3
 * both requiring `ok === true` (see above), and it CAN be the correct
 * answer — there is no proven-good backup in the set to protect. But it is
 * also the most destructive possible output of this module, and in task 2
 * this becomes a real `restic forget --prune` over the entire repository.
 * If `ok=false` came from a transient bookkeeping failure downstream of a
 * perfectly good restic snapshot (rather than actual data corruption), this
 * function alone would happily recommend erasing the whole history. THIS
 * MODULE DOES NOT GUARD AGAINST THAT — the real safety net against
 * forget-to-zero lives in the executor (stage 5 task 2's `backup-prune.ts`),
 * which must refuse to ever delete the single most recent snapshot in a
 * repository regardless of what `planForget` says. `planForget` stays a
 * pure, literal implementation of the policy above; it does not second-guess
 * `ok` values it was given.
 *
 * TIMEZONE: all calendar bucketing (day/month/year keys) uses UTC
 * (`getUTCFullYear`/`getUTCMonth`/`getUTCDate`), never the host's local
 * timezone. restic's `snapshots --json` reports `time` as RFC3339 with a
 * `Z`/UTC offset, and this function must produce the same day/month/year
 * buckets regardless of what timezone the Node process happens to run in
 * (CI runners, the owner's laptop, and the production host are not
 * guaranteed to share a TZ). A snapshot at 23:59 UTC and one at 00:01 UTC
 * the next instant ARE different days.
 *
 * PREDEPLOY BOUNDARY: `predeployKeepDays` is real elapsed duration (`now -
 * time`), not a calendar-day difference, matching restic's `--keep-within`
 * semantics (restic's `withinDuration` policy keeps a snapshot when
 * `snapshot.Time.After(now - duration)` — strictly after, so a snapshot
 * exactly `duration` old is NOT kept by this rule). This function reproduces
 * that: the cutoff is `now.getTime() - predeployKeepDays * 86_400_000`, and a
 * snapshot is kept only if its time is strictly greater than the cutoff. A
 * predeploy snapshot exactly 21×24h old therefore falls through to rule 3 —
 * it is forgotten unless GFS bucketing or last-success also claims it. This
 * boundary choice is asserted directly by a test.
 *
 * INVALID `time`: if `Date` cannot parse a snapshot's `time` string, that
 * snapshot is excluded from every rule (there is no reliable way to know its
 * recency, its calendar bucket, or how it compares to any other snapshot) —
 * it always lands in `forget`. This is the conservative choice: a snapshot
 * with corrupt metadata should not be silently protected forever by
 * accident.
 */

export interface RetentionPolicy {
  keepDaily: number;
  keepMonthly: number;
  keepYearly: number;
  predeployKeepDays: number;
  /**
   * N новейших снимков слоя неприкосновенны, к какому бы календарному бакету
   * они ни относились (BKP-F20, живой прогон 2026-08-17).
   *
   * GFS-сетка начинается с суток, а догоняющий prune-тик идёт после каждого
   * рестарта панели. Сложение этих двух фактов на живом хосте уничтожило
   * последний ЦЕЛЫЙ снимок в день порчи данных: клиент портит данные утром,
   * дневной бакет схлопывается до новейшего (уже порченого) снимка вечером —
   * и «восстановить вчерашнее» превращается в «восстановить порчу». Ровно
   * основной сценарий спеки §13 («клиент снёс раздел, кривая миграция побила
   * базу»), у которого не было защиты ВНУТРИ суток; правило «последний
   * успешный неприкосновенен» хранило один снимок — как раз порченый.
   *
   * keepLast — про НЕДАВНЕЕ, а не про удачное: хранятся новейшие вне
   * зависимости от ok, потому что «плохой» в терминах backup_runs снимок всё
   * ещё может держать байты, которых больше нигде нет.
   */
  keepLast: number;
}

/** Spec §7 defaults: ~10 days daily, ~6 months monthly, ~2 years yearly,
 *  21-day predeploy grace period, 3 новейших вне сетки (BKP-F20). Single
 *  source of truth — do not repeat these numbers elsewhere. */
export const DEFAULT_RETENTION: RetentionPolicy = {
  keepDaily: 10,
  keepMonthly: 6,
  keepYearly: 2,
  predeployKeepDays: 21,
  keepLast: 3,
};

export interface SnapshotMeta {
  id: string;
  /** ISO-8601 instant, as reported by `restic snapshots --json`'s `time`. */
  time: string;
  predeploy: boolean;
  ok: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

interface ParsedSnapshot extends SnapshotMeta {
  parsedTime: Date;
}

/** Keep only snapshots whose `time` parses to a valid instant — see the
 *  INVALID `time` note on the module doc comment for why an unparseable
 *  entry is silently excluded here rather than throwing. */
function parseSnapshots(snapshots: SnapshotMeta[]): ParsedSnapshot[] {
  const out: ParsedSnapshot[] = [];
  for (const s of snapshots) {
    const parsedTime = new Date(s.time);
    if (Number.isNaN(parsedTime.getTime())) continue;
    out.push({ ...s, parsedTime });
  }
  return out;
}

function dayKeyUtc(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
    d.getUTCDate(),
  ).padStart(2, '0')}`;
}

function monthKeyUtc(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function yearKeyUtc(d: Date): string {
  return `${d.getUTCFullYear()}`;
}

/**
 * restic's own `--keep-X` bucketing algorithm: walk snapshots newest-first,
 * and for each snapshot compute its bucket key (day/month/year). The first
 * snapshot seen for a given key is by construction the freshest in that
 * bucket (input is sorted descending), so it is kept; every later snapshot
 * with the same key is a repeat of an already-decided bucket and is skipped.
 * Once `keepN` DISTINCT buckets have been kept, stop — because the input is
 * sorted descending, every subsequent key is guaranteed to be new (bucket
 * keys, once left, never recur), so there is nothing left to do.
 *
 * This counts "the last N periods that have a snapshot", not "the last N
 * calendar periods before now" — a repo whose newest snapshot is a year old
 * still gets its most recent `keepDaily` snapshot-days kept, exactly like
 * real restic (which also buckets relative to the snapshot set, not to wall
 * clock time — `now` is not a parameter of this helper on purpose).
 */
function bucketKeepIds(
  sortedDesc: ParsedSnapshot[],
  keepN: number,
  keyOf: (d: Date) => string,
): Set<string> {
  const keep = new Set<string>();
  if (keepN <= 0) return keep;

  let lastKey: string | undefined;
  let bucketsSeen = 0;
  for (const snap of sortedDesc) {
    const key = keyOf(snap.parsedTime);
    if (key === lastKey) continue; // not the freshest snapshot of its bucket
    lastKey = key;
    bucketsSeen++;
    if (bucketsSeen > keepN) break; // budget exhausted; all remaining keys are new
    keep.add(snap.id);
  }
  return keep;
}

/**
 * Given all snapshots and `now`, decide which snapshot ids to keep and which
 * to forget. See the module doc comment for rule order, TZ handling, the
 * predeploy boundary, and invalid-`time` handling.
 *
 * `now`/`snapshot.time` are always caller-supplied — this function never
 * calls `Date.now()`/`new Date()` with no argument, so it is fully
 * deterministic and safe to unit test with synthetic timestamps.
 */
export function planForget(
  snapshots: SnapshotMeta[],
  now: Date,
  policy: RetentionPolicy = DEFAULT_RETENTION,
): { keep: string[]; forget: string[] } {
  if (snapshots.length === 0) return { keep: [], forget: [] };

  const valid = parseSnapshots(snapshots);
  const keepSet = new Set<string>();

  // Rule 0 (BKP-F20): the newest keepLast snapshots, unconditional — ok or
  // not, whatever calendar bucket they fall into. Protects the intra-day
  // "last copy before the corruption" that GFS granularity cannot see.
  const newestFirst = [...valid].sort((a, b) => b.parsedTime.getTime() - a.parsedTime.getTime());
  for (const s of newestFirst.slice(0, Math.max(0, policy.keepLast))) {
    keepSet.add(s.id);
  }

  // Rule 1: last successful snapshot, unconditional.
  let lastSuccess: ParsedSnapshot | undefined;
  for (const s of valid) {
    if (!s.ok) continue;
    if (!lastSuccess || s.parsedTime.getTime() > lastSuccess.parsedTime.getTime()) {
      lastSuccess = s;
    }
  }
  if (lastSuccess) keepSet.add(lastSuccess.id);

  // Rule 2: predeploy snapshots within the grace period (elapsed duration,
  // strictly-after cutoff — see PREDEPLOY BOUNDARY in the module doc).
  const predeployCutoffMs = now.getTime() - policy.predeployKeepDays * DAY_MS;
  for (const s of valid) {
    if (s.predeploy && s.parsedTime.getTime() > predeployCutoffMs) {
      keepSet.add(s.id);
    }
  }

  // Rule 3: GFS bucketing, ok-only (see module doc for why `ok` is filtered
  // here even though the plan text does not spell it out for this rule).
  const okSortedDesc = valid
    .filter((s) => s.ok)
    .sort((a, b) => b.parsedTime.getTime() - a.parsedTime.getTime());

  for (const id of bucketKeepIds(okSortedDesc, policy.keepDaily, dayKeyUtc)) keepSet.add(id);
  for (const id of bucketKeepIds(okSortedDesc, policy.keepMonthly, monthKeyUtc)) keepSet.add(id);
  for (const id of bucketKeepIds(okSortedDesc, policy.keepYearly, yearKeyUtc)) keepSet.add(id);

  const keep: string[] = [];
  const forget: string[] = [];
  for (const s of snapshots) {
    if (keepSet.has(s.id)) keep.push(s.id);
    else forget.push(s.id);
  }
  return { keep, forget };
}
