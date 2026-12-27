import { eq, and, ne, gte, lt, asc, sql } from 'drizzle-orm';
import { servers, projects, trafficStats } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { TrafficStats, TopPath } from '@fd/shared';
import { getExecutor, type Executor, type PrivateKeyResolver } from '../lib/executor/index.js';
import { sanitizeDomain } from '../pipeline/caddy-config.js';
import { projectAddresses } from './caddy-service.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Traffic metrics from Caddy's own JSON access logs (task П5, ROADMAP §3.5) —
 * carries forward a feature that lived in the old FNO/LVP admin panels. Two
 * halves:
 *
 *   1. A pure parser (`parseAccessLogLines`) — no I/O, tested on fixture log
 *      lines.
 *   2. An impure daily job (`runTrafficScheduleTick`, wired up by
 *      traffic-scheduler.ts) that reads the tail of each project's access-log
 *      files over the SAME executor abstraction the rest of the pipeline uses
 *      (getExecutor — local for the panel's own host, SSH for remote owner
 *      servers), buckets what it read by UTC day, and upserts one
 *      `traffic_stats` row per (day, project).
 *
 * Deliberately per-PROJECT, not per-domain: `traffic_stats`'s unique key is
 * (day, projectId), matching the spec. A project can answer on several
 * domains (platform address + custom domains) — see `projectAddresses` in
 * caddy-service.ts — and every one of them gets its own Caddy access-log file
 * (caddy-config.ts). This module merges all of a project's log files before
 * aggregating, so "the project got 500 requests today" counts every address
 * visitors used, not just the primary one.
 */

/**
 * Where Caddy writes access logs (caddy-config.ts renders this same path,
 * via `sanitizeDomain` — the two MUST stay in sync, which is why this module
 * imports that function instead of re-deriving the slug itself).
 *
 * `/var/log/caddy/` — the directory apt's Caddy package already owns
 * (caddy:caddy) before this code ever runs, deliberately NOT a new directory
 * under `/var/lib/frostdeploy/` (review fix-wave 1, C1/C2: a fresh path would
 * need its own creation step racing the very first config apply, and would
 * fight `scripts/dist/install.sh`'s ownership of the `/var/lib/frostdeploy` tree).
 * Readability for the reading side (this module, local or over SSH) comes
 * from the log file's own `"mode": "0640"` (caddy-config.ts) plus the
 * reading user's membership in the `caddy` group — the SAME grant
 * `scripts/harden-host.sh` §7b already makes for the admin socket, on every
 * managed server (the SSH user harden-host.sh runs as there defaults to
 * `frostdeploy`, `packages/db/src/schema/servers.ts`'s `sshUser` default —
 * not root, so this grant is load-bearing, not redundant).
 */
export const ACCESS_LOG_DIR = '/var/log/caddy';

/** `tail -c` byte budget per file — matches the roll_size_mb=10 rollover, so one read covers at least half of the active file even under sustained traffic. */
const TAIL_BYTES = 5_000_000;

export function accessLogPath(domain: string): string {
  return `${ACCESS_LOG_DIR}/access-${sanitizeDomain(domain)}.log`;
}

interface RawLogLine {
  ts?: number;
  status?: number;
  size?: number;
  request?: { host?: string; uri?: string };
}

export interface ParsedTraffic {
  requests: number;
  bytes: number;
  statuses: Record<string, number>;
  topPaths: TopPath[];
}

function statusClassOf(status: unknown): string | undefined {
  if (typeof status !== 'number' || !Number.isFinite(status)) return undefined;
  const cls = Math.floor(status / 100);
  return cls >= 1 && cls <= 5 ? `${cls}xx` : undefined;
}

/**
 * Разбор строк лога в записи — ЕДИНСТВЕННОЕ место, где вызывается
 * `JSON.parse` (§3.5).
 *
 * Раньше разбор жил в двух функциях, и горячий путь (`aggregateProjectTraffic`)
 * проходил по одним и тем же строкам ДВАЖДЫ: сперва раскладывая их по дням по
 * полю `ts`, потом агрегируя. Хвост — до 5 МБ НА ДОМЕН, и проект с
 * несколькими доменами платил вдвое на каждом суточном тике. Багом это не
 * было и сегодня приемлемо; просто платить за это незачем.
 *
 * Битые строки отбрасываются МОЛЧА, а не считаются ошибкой: `tail -c` читает
 * фиксированное окно байт, поэтому первая строка чтения регулярно оказывается
 * записью, разрезанной пополам. Считать это достойным лога провалом разбора —
 * значит спамить на каждом тике, для каждого сайта, всегда.
 */
export function parseAccessLogEntries(lines: string[]): RawLogLine[] {
  const entries: RawLogLine[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    try {
      entries.push(JSON.parse(line) as RawLogLine);
    } catch {
      continue;
    }
  }
  return entries;
}

/**
 * Aggregates already-parsed log entries (Caddy's default access-log format —
 * fields used: `status`, `size`, `request.uri`). Pure, no day bucketing of
 * its own — the caller (`bucketEntriesByUtcDay` below,
 * `runTrafficScheduleTick`) decides which entries belong to which day before
 * calling this.
 */
export function aggregateAccessLogEntries(entries: RawLogLine[]): ParsedTraffic {
  let requests = 0;
  let bytes = 0;
  const statuses: Record<string, number> = {};
  const pathCounts = new Map<string, number>();

  for (const entry of entries) {
    requests++;
    bytes += typeof entry.size === 'number' ? entry.size : 0;

    const statusClass = statusClassOf(entry.status);
    if (statusClass) statuses[statusClass] = (statuses[statusClass] ?? 0) + 1;

    const uri = entry.request?.uri;
    if (uri) {
      const path = uri.split('?')[0] || uri;
      pathCounts.set(path, (pathCounts.get(path) ?? 0) + 1);
    }
  }

  const topPaths: TopPath[] = [...pathCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([path, count]) => ({ path, count }));

  return { requests, bytes, statuses, topPaths };
}

/**
 * Строчный вход, оставленный ради спеки (`task-5-brief.md` фиксирует именно
 * эту сигнатуру) и ради читаемости тестов. Горячий путь им НЕ пользуется —
 * он разбирает строки один раз и дальше работает записями.
 */
export function parseAccessLogLines(lines: string[]): ParsedTraffic {
  return aggregateAccessLogEntries(parseAccessLogEntries(lines));
}

/** UTC calendar day, `YYYY-MM-DD`, from a Caddy `ts` field (epoch seconds, float). */
function utcDayOf(tsSeconds: number): string {
  return new Date(tsSeconds * 1000).toISOString().slice(0, 10);
}

/**
 * Splits already-parsed log entries into per-UTC-day buckets, reading each
 * entry's own `ts` field. Entries without a usable `ts` are dropped.
 *
 * Kept separate from `aggregateAccessLogEntries` on purpose: the spec-mandated
 * `parseAccessLogLines` signature (task-5-brief.md) has no day dimension, so
 * day bucketing has to happen before aggregation, not inside it.
 *
 * Работает ЗАПИСЯМИ, а не строками (§3.5): раньше эта функция сама звала
 * `JSON.parse`, и горячий путь разбирал каждую строку дважды.
 */
export function bucketEntriesByUtcDay(entries: RawLogLine[]): Map<string, RawLogLine[]> {
  const buckets = new Map<string, RawLogLine[]>();
  for (const entry of entries) {
    const ts = entry.ts;
    if (typeof ts !== 'number' || !Number.isFinite(ts)) continue;

    const day = utcDayOf(ts);
    const bucket = buckets.get(day);
    if (bucket) bucket.push(entry);
    else buckets.set(day, [entry]);
  }
  return buckets;
}

/**
 * Tail of one domain's access-log file, split into lines. `[]` for a file
 * that does not exist yet (a project with no traffic) or that the executor
 * could not read — never throws, this is a best-effort daily job, and one
 * unreadable file must not stop the rest of the tick.
 *
 * A missing file is silent (routine — no traffic log yet). Anything else
 * that keeps `tail` from succeeding gets a `console.warn`: the most likely
 * other cause is EACCES from the log file's `"mode": "0640"`
 * (caddy-config.ts) not actually being readable by this process — e.g. the
 * reading user missing from the `caddy` group (review fix-wave 1, I2) — and
 * that failure silently reports zero traffic forever unless something
 * surfaces it.
 */
const NO_SUCH_FILE_RE = /no such file/i;

export async function readAccessLogTail(executor: Executor, domain: string): Promise<string[]> {
  const path = accessLogPath(domain);
  try {
    const result = await executor.exec('tail', ['-c', String(TAIL_BYTES), path], {
      allowNonZero: true,
      timeout: 30_000,
    });
    if (result.exitCode !== 0) {
      if (!NO_SUCH_FILE_RE.test(result.stderr)) {
        console.warn(
          `[traffic-service] tail ${path} failed (exit ${result.exitCode}): ${
            result.stderr || result.stdout || '(no output)'
          }`,
        );
      }
      return [];
    }
    return result.stdout.split('\n');
  } catch (err) {
    console.warn(`[traffic-service] tail ${path} threw:`, err);
    return [];
  }
}

/**
 * Per-path max-merge for `topPathsJson`: each path's count never goes down
 * either, for the same reason the counters below don't (see `upsertTrafficStats`).
 */
function mergeTopPathsMax(existing: TopPath[], fresh: TopPath[]): TopPath[] {
  const counts = new Map<string, number>();
  for (const { path, count } of existing) counts.set(path, count);
  for (const { path, count } of fresh) counts.set(path, Math.max(counts.get(path) ?? 0, count));
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([path, count]) => ({ path, count }));
}

/**
 * Upserts one `traffic_stats` row for (day, projectId), idempotently — but
 * NOT by blind replace (review fix-wave 1, I3). A blind replace looked
 * idempotent in isolation, but is not once the *same day* gets aggregated
 * more than once: `traffic-scheduler.ts` runs a startup catch-up tick on
 * EVERY panel restart (i.e. every release), and the bounded `tail -c` read
 * (`TAIL_BYTES`) can legitimately see FEWER lines for "today" on a later
 * tick than an earlier one saw — the file has grown and rolled past some of
 * what the first tick read. A blind replace would make the displayed
 * request count for today visibly DROP after a routine deploy, which reads
 * as "traffic to my site fell", not as an artefact of log rotation.
 *
 * So each numeric counter takes `max(existing, fresh)` instead of `fresh`
 * outright — monotonically non-decreasing within a day, at the cost of the
 * number no longer being an exact "what the current tail shows" snapshot.
 * `topPathsJson` gets the same treatment per-path (`mergeTopPathsMax`).
 * Documented as approximate to the reader: `TrafficCard` in the UI, this
 * module's own doc, `docs/map/caddy-domains.md`, and ROADMAP §3.5 all say so
 * — this was never meant to be exact, see the KNOWN LIMITATION below for the
 * complementary undercount case max() does NOT fix.
 *
 * KNOWN LIMITATION, inherent to the bounded `tail -c` read: once a day's log
 * lines roll ENTIRELY past the 10mb/3-file window (roll_size_mb/roll_keep in
 * caddy-config.ts) — not just shrunk within one tick, but absent from every
 * subsequent tick — that day simply stops being touched at all, so its
 * last-computed (already max-merged) row is what the UI keeps showing
 * forever, neither growing nor correcting. A quiet site's history stays
 * accurate for a while; a busy site's oldest hours within a day can be
 * undercounted once the file has rolled past them entirely. Acceptable for a
 * daily observability card, not for billing.
 */
function upsertTrafficStats(
  db: DbClient,
  projectId: string,
  day: string,
  parsed: ParsedTraffic,
): void {
  const fresh = {
    requests: parsed.requests,
    bytesOut: parsed.bytes,
    status2xx: parsed.statuses['2xx'] ?? 0,
    status3xx: parsed.statuses['3xx'] ?? 0,
    status4xx: parsed.statuses['4xx'] ?? 0,
    status5xx: parsed.statuses['5xx'] ?? 0,
  };

  const existing = db
    .select()
    .from(trafficStats)
    .where(and(eq(trafficStats.projectId, projectId), eq(trafficStats.day, day)))
    .get();

  if (existing) {
    db.update(trafficStats)
      .set({
        requests: Math.max(existing.requests, fresh.requests),
        bytesOut: Math.max(existing.bytesOut, fresh.bytesOut),
        status2xx: Math.max(existing.status2xx, fresh.status2xx),
        status3xx: Math.max(existing.status3xx, fresh.status3xx),
        status4xx: Math.max(existing.status4xx, fresh.status4xx),
        status5xx: Math.max(existing.status5xx, fresh.status5xx),
        topPathsJson: JSON.stringify(
          mergeTopPathsMax(JSON.parse(existing.topPathsJson) as TopPath[], parsed.topPaths),
        ),
        updatedAt: sql`(datetime('now'))`,
      })
      .where(eq(trafficStats.id, existing.id))
      .run();
  } else {
    db.insert(trafficStats)
      .values({ projectId, day, ...fresh, topPathsJson: JSON.stringify(parsed.topPaths) })
      .run();
  }
}

/** Review fix-wave 1, F-14: `traffic_stats` is append-only otherwise and would grow forever. */
export const TRAFFIC_STATS_RETENTION_DAYS = 400;

/**
 * Deletes `traffic_stats` rows older than the retention window. `day` is a
 * plain `YYYY-MM-DD` string (schema comment), which sorts lexicographically
 * identically to chronologically, so a string comparison against a
 * same-shaped cutoff is exact — no `Date.parse` needed on the stored column.
 * Wired into the existing daily `cleanup` job (`backup-scheduler.ts`'s
 * `runCleanupJob`) rather than a job/timer of its own: one job owning every
 * retention window is easier to reason about than one per table — the same
 * call `runCleanupJob`'s own doc already makes for `deployment_logs`/
 * `audit_log`. Returns the number of rows removed.
 */
export function pruneOldTrafficStats(db: DbClient, now: number = Date.now()): number {
  const cutoff = new Date(now - TRAFFIC_STATS_RETENTION_DAYS * DAY_MS).toISOString().slice(0, 10);
  return db.delete(trafficStats).where(lt(trafficStats.day, cutoff)).run().changes;
}

/**
 * One project: reads every bound domain's access-log tail, merges lines by
 * UTC day across all of them (a project answering on 3 domains is still ONE
 * traffic_stats row per day — see the module doc), and upserts a row per day
 * actually seen in this read. Returns the number of days upserted.
 */
export async function aggregateProjectTraffic(
  db: DbClient,
  executor: Executor,
  projectId: string,
  domains: string[],
): Promise<number> {
  // Записи, а не строки: разбор происходит РОВНО ОДИН раз на строку лога
  // (§3.5). До этого хвост каждого домена — до 5 МБ — проходился дважды.
  const byDay = new Map<string, RawLogLine[]>();

  for (const domain of domains) {
    const lines = await readAccessLogTail(executor, domain);
    const buckets = bucketEntriesByUtcDay(parseAccessLogEntries(lines));
    for (const [day, dayEntries] of buckets) {
      const existing = byDay.get(day);
      if (existing) existing.push(...dayEntries);
      else byDay.set(day, dayEntries);
    }
  }

  for (const [day, dayEntries] of byDay) {
    upsertTrafficStats(db, projectId, day, aggregateAccessLogEntries(dayEntries));
  }

  return byDay.size;
}

/**
 * One scheduling pass: every OWNER server (guest Caddy is never touched —
 * caddy-domains.md invariant 8, so there is no access log to read there
 * either) that isn't explicitly `disabled`, every non-stopped project on it,
 * aggregated via `aggregateProjectTraffic`. Isolated per server/project — one
 * server's SSH failure or one project's bad log file never stops the rest —
 * and never throws itself, matching every sibling scheduler tick in this
 * codebase (backup-scheduler.ts's module doc): this runs off a bare timer
 * callback, where an escaping exception is an uncaught exception that takes
 * the whole panel down.
 *
 * `status` filter (review fix-wave 1, F-7): only `disabled` is skipped —
 * the one status that is an explicit owner decision ("stop touching this
 * server"), same as the guest check right below it. `provisioning` and
 * `unreachable` are attempted anyway: `getExecutor` already fails closed and
 * isolated for a genuinely unreachable host (the catch right below), and a
 * server flips out of either status on its own once it comes up — no
 * scheduler-side bookkeeping needed to notice that, same as every other
 * status this codebase does not gate scheduling on today (`backup-scheduler.ts`
 * doesn't either; `runBackupScheduleTick`'s own gate is
 * `isServerBackupConfigured`, not `status`).
 *
 * NOT a `jobs` row (unlike backups — `enqueueBackup`): the queue's per-server
 * exclusivity exists to keep operations that touch the SAME resources a
 * deploy touches (disk, systemd units, restic locks) from racing one.
 * Reading a log tail and upserting one `traffic_stats` row touches neither —
 * it is read-only against the filesystem and its own write is an idempotent
 * upsert (`upsertTrafficStats`'s max-merge, see its own doc) — so there is
 * nothing here for a lease to protect, and going through the queue would
 * only add latency for no safety gained.
 */
export async function runTrafficScheduleTick(
  db: DbClient,
  resolvePrivateKey: PrivateKeyResolver,
): Promise<void> {
  const allServers = (() => {
    try {
      return db.select().from(servers).all();
    } catch (err) {
      console.error('[traffic-scheduler] failed to read servers:', err);
      return [];
    }
  })();

  for (const server of allServers) {
    if (server.profile === 'guest') continue;
    if (server.status === 'disabled') continue;

    let executor: Executor;
    try {
      executor = await getExecutor(server, resolvePrivateKey);
    } catch (err) {
      console.error(`[traffic-scheduler] ${server.id}: no executor:`, err);
      continue;
    }

    const projectRows = db
      .select()
      .from(projects)
      .where(and(eq(projects.serverId, server.id), ne(projects.status, 'stopped')))
      .all();

    for (const project of projectRows) {
      try {
        const domains = projectAddresses(db, project);
        if (domains.length === 0) continue;
        await aggregateProjectTraffic(db, executor, project.id, domains);
      } catch (err) {
        console.error(`[traffic-scheduler] ${server.id}/${project.id} FAILED:`, err);
      }
    }
  }
}

/**
 * Plain DB read for the UI card (`GET /:id/traffic` in routes/projects.ts) —
 * no SSH, no I/O, just the last `days` UTC calendar days of already-aggregated
 * rows, oldest first (so a sparkline can render left-to-right without its own
 * sort).
 */
export function getProjectTrafficStats(
  db: DbClient,
  projectId: string,
  days = 7,
  now: Date = new Date(),
): TrafficStats[] {
  const todayKey = now.toISOString().slice(0, 10);
  const todayMidnight = Date.parse(`${todayKey}T00:00:00.000Z`);
  const startDay = new Date(todayMidnight - (days - 1) * DAY_MS).toISOString().slice(0, 10);

  const rows = db
    .select()
    .from(trafficStats)
    .where(and(eq(trafficStats.projectId, projectId), gte(trafficStats.day, startDay)))
    .orderBy(asc(trafficStats.day))
    .all();

  return rows.map((r) => ({
    day: r.day,
    projectId: r.projectId,
    serviceId: r.serviceId,
    requests: r.requests,
    bytesOut: r.bytesOut,
    status2xx: r.status2xx,
    status3xx: r.status3xx,
    status4xx: r.status4xx,
    status5xx: r.status5xx,
    topPaths: JSON.parse(r.topPathsJson) as TopPath[],
  }));
}
