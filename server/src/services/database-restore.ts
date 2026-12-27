import {
  closeSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import { PROJECT_DB_SLUG_RE } from '@fd/shared';
import type { Executor } from '../lib/executor/types.js';
import { LocalExecutor } from '../lib/executor/local.js';
import {
  getExecutor,
  getSshTarget,
  rsyncPush,
  shellQuote,
  type PrivateKeyResolver,
  type SshTarget,
} from '../lib/executor/index.js';
import { redactValues } from '../lib/executor/spawn.js';
import { resticBin, resolveResticEnv, panelScratchRoot } from './backup-restic-env.js';
import {
  AGENT_STATE_DIR,
  REMOTE_STAGING_DIRNAME,
  CALLER_HOME_CMD,
  parseResticLsJson,
  resolveSitesSnapshot,
  sweepOrphanedRestoreScratch,
} from './backup-restore.js';
import { DatabaseServiceError, getDatabaseRow, helperPath } from './database-service.js';

/**
 * Restoring a managed PostgreSQL database from a nightly snapshot (§3.18).
 *
 * The snapshot ALREADY contains `pg/<slug>.dump` — the agent has been writing
 * it since task П6 — but there was no way back from the panel: the procedure
 * lived in `docs/runbooks/07-restore.md` and required an operator with SSH.
 * This module is that path, built on the same three pieces the granular
 * `shared/` restore uses (stage 7b, `backup-restore.ts`):
 *
 *   1. the panel does the restic work ITSELF, on its own host, into its own
 *      scratch (credentials never leave the panel, a `restic restore --target
 *      /` on a client server never happens — spec §13.1);
 *   2. the result is uploaded to `~<ssh-user>/.fd-restore/<uuid>/` on the
 *      target;
 *   3. a validating root helper does the privileged part.
 *
 * The one thing that is NOT copied from 7b is the helper's argument style. The
 * dump is fed to `fd-db --restore <slug>` **through stdin**, redirected by the
 * caller's own unprivileged shell — so the panel never gets the right to run
 * `pg_restore` with arguments of its choosing (`-d postgres`, `--role`, a
 * remote `-h`), and the helper never has to validate a file path it did not
 * create. Two things that would each be a much bigger surface than this feature
 * is worth.
 */

/** Custom-format archives start with this magic — `pg_dump -Fc`'s own header. */
const PGDMP_MAGIC = 'PGDMP';

const SCRATCH_PREFIX = 'pgrestore-';
const LS_TIMEOUT_MS = 5 * 60_000;
const RESTORE_TIMEOUT_MS = 60 * 60_000;
const APPLY_TIMEOUT_MS = 60 * 60_000;

export interface PgRestoreDeps {
  db: DbClient;
  resolvePrivateKey: PrivateKeyResolver;
  /** Panel-local executor for restic (injectable for tests). */
  localExecutor?: Executor;
  /** Executor for the target server (injectable for tests; default getExecutor). */
  targetExecutorFor?: (serverId: string) => Promise<Executor>;
  /** rsync transport (injectable for tests; default rsyncPush). */
  rsync?: (ssh: SshTarget, localDir: string, remoteDir: string) => Promise<void>;
  /** TEST-ONLY escape hatch — see backup-restic-env.ts. */
  resticEnvOverride?: Record<string, string>;
}

/**
 * Where the agent's logical dump of one managed database sits INSIDE a
 * snapshot.
 *
 * The staging directory carries a random suffix (`staging/<instance>.XXXXXX`,
 * `scripts/fd-backup`), hence the single `*` component — restic's include
 * patterns do not cross `/` on a `*`, so this cannot widen to anything else.
 */
export function pgDumpIncludePath(slug: string): string {
  return `${AGENT_STATE_DIR}/staging/*/pg/${slug}.dump`;
}

/** Same path as a matcher, for reading a `restic ls` listing. */
function isPgDumpEntry(path: string, slug: string): boolean {
  const re = new RegExp(
    `^${AGENT_STATE_DIR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/staging/[^/]+/pg/${slug}\\.dump$`,
  );
  return re.test(path);
}

/** What a restore of this project's database WOULD read. No data moves. */
export interface PgRestorePlan {
  /** The snapshot actually chosen — `latest` is resolved inside the sites layer. */
  snapshotId: string;
  slug: string;
  dbName: string;
  /** False when this snapshot predates the database (or the agent never saw it). */
  found: boolean;
  bytes: number;
}

/**
 * Everything this module needs about the project, or a `DatabaseServiceError`
 * the routes already know how to turn into HTTP.
 *
 * The row is the source of truth for BOTH the slug and the server (review I6,
 * the same reason `--drop`/`--dump` use it): the snapshot was written for the
 * slug the database was created under, and renaming the project does not move
 * either the database or its dump.
 */
function loadRow(
  db: DbClient,
  projectId: string,
): {
  row: NonNullable<ReturnType<typeof getDatabaseRow>>;
  serverId: string;
} {
  const row = getDatabaseRow(db, projectId);
  if (!row) {
    throw new DatabaseServiceError(
      'NOT_FOUND',
      'У проекта нет базы данных — создайте её, прежде чем восстанавливать',
      404,
    );
  }
  if (!PROJECT_DB_SLUG_RE.test(row.slug)) {
    throw new DatabaseServiceError('INVALID_SLUG', `Испорченный слаг базы: ${row.slug}`, 400);
  }
  return { row, serverId: row.serverId };
}

function requireServer(db: DbClient, serverId: string): typeof servers.$inferSelect {
  const server = db.select().from(servers).where(eq(servers.id, serverId)).get();
  if (!server) throw new DatabaseServiceError('SERVER_NOT_FOUND', 'Сервер не найден', 404);
  return server;
}

async function resticEnvFor(
  deps: PgRestoreDeps,
  serverId: string,
): Promise<Record<string, string>> {
  const resolved = resolveResticEnv(deps.db, serverId, deps.resticEnvOverride);
  if (!resolved.ok) {
    throw new DatabaseServiceError('BACKUPS_NOT_CONFIGURED', resolved.reason, 409);
  }
  return resolved.env;
}

/**
 * `POST /:id/database/restore/dry-run` — is this database in that snapshot, and
 * how big is its dump.
 *
 * Read-only (a `restic ls`), so no re-auth — the same rule the granular
 * dry-run follows. It exists because the alternative is finding out AFTER the
 * `--clean`: a snapshot taken before the database was created contains no dump
 * at all, and discovering that at the apply stage would mean an emptied
 * database and nothing to fill it with.
 */
export async function planPgRestore(
  deps: PgRestoreDeps,
  projectId: string,
  snapshotId: string,
): Promise<PgRestorePlan> {
  const { row, serverId } = loadRow(deps.db, projectId);
  requireServer(deps.db, serverId);
  const local = deps.localExecutor ?? new LocalExecutor();
  const env = await resticEnvFor(deps, serverId);

  const resolved = await resolveSitesSnapshot(local, env, snapshotId);
  const ls = await local.exec(resticBin(), ['ls', '--json', '--no-lock', resolved], {
    env,
    cleanEnv: true,
    timeout: LS_TIMEOUT_MS,
    allowNonZero: true,
  });
  if (ls.exitCode !== 0) {
    const redact = redactValues(Object.values(env));
    throw new DatabaseServiceError(
      'SNAPSHOT_READ_FAILED',
      redact(`restic ls завершился с кодом ${ls.exitCode}: ${ls.stderr || ls.stdout}`.trim()),
      502,
    );
  }

  const entry = parseResticLsJson(ls.stdout).find(
    (e) => e.type === 'file' && isPgDumpEntry(e.path, row.slug),
  );
  return {
    snapshotId: resolved,
    slug: row.slug,
    dbName: row.dbName,
    found: Boolean(entry),
    bytes: entry?.size ?? 0,
  };
}

export interface PgRestoreResult {
  ok: boolean;
  snapshotId: string;
  dbName: string;
  bytes: number;
  /**
   * `pg_restore` reached the end but skipped this many statements. NOT a
   * success: part of the data is there and part is not, and the panel says the
   * number out loud rather than letting «Восстановлено» cover it.
   */
  ignoredErrors: number;
}

// One at a time in this process — the same discipline (and the same reason) as
// `backup-restore.ts`'s restoreInFlight: two concurrent `--clean` restores into
// one database would interleave DROPs and CREATEs unpredictably.
let pgRestoreInFlight = false;

/**
 * `POST /:id/database/restore` — the real thing.
 *
 * Ordered so the destructive step is LAST and everything that can refuse
 * refuses before it: the dump is fetched, its magic bytes are checked, and only
 * then does `--clean` touch the live database. A restore that dies half way
 * still leaves the site broken — that is inherent to `--clean` and is what the
 * confirmation dialog is for — but it must never be caused by something the
 * panel could have noticed first.
 */
export async function runPgRestore(
  deps: PgRestoreDeps,
  projectId: string,
  snapshotId: string,
): Promise<PgRestoreResult> {
  const { row, serverId } = loadRow(deps.db, projectId);
  const server = requireServer(deps.db, serverId);

  if (pgRestoreInFlight) {
    throw new DatabaseServiceError(
      'RESTORE_IN_PROGRESS',
      'Восстановление базы уже идёт — дождитесь его завершения',
      409,
    );
  }
  pgRestoreInFlight = true;

  const local = deps.localExecutor ?? new LocalExecutor();
  let scratch: string | null = null;
  let remoteStaging: string | null = null;
  let target: Executor | null = null;

  try {
    const env = await resticEnvFor(deps, serverId);
    const redact = redactValues(Object.values(env));
    // Layer guard BEFORE any work (the same reason `runRestore` does it): a
    // platform snapshot holds no project data, and a layer-blind `latest` on
    // the panel's own host easily resolves to one.
    const resolved = await resolveSitesSnapshot(local, env, snapshotId);

    mkdirSync(panelScratchRoot(), { recursive: true });
    sweepOrphanedRestoreScratch(panelScratchRoot());
    scratch = mkdtempSync(join(panelScratchRoot(), SCRATCH_PREFIX));

    const restored = await local.exec(
      resticBin(),
      [
        'restore',
        resolved,
        '--target',
        scratch,
        '--include',
        pgDumpIncludePath(row.slug),
        '--retry-lock=10m',
      ],
      { env, cleanEnv: true, timeout: RESTORE_TIMEOUT_MS, allowNonZero: true },
    );
    if (restored.exitCode !== 0) {
      throw new DatabaseServiceError(
        'SNAPSHOT_READ_FAILED',
        redact(
          `restic restore завершился с кодом ${restored.exitCode}: ${restored.stderr || restored.stdout}`.trim(),
        ),
        502,
      );
    }

    const dumpPath = findRestoredDump(scratch, row.slug);
    if (!dumpPath) {
      // The most likely reason by far: the snapshot is older than the database.
      // Saying so beats "restore succeeded, 0 files".
      throw new DatabaseServiceError(
        'DUMP_NOT_IN_SNAPSHOT',
        `В снимке нет дампа базы ${row.dbName} — вероятно, он снят раньше, чем база была создана. База НЕ тронута.`,
        409,
      );
    }
    const bytes = statSync(dumpPath).size;
    assertCustomFormatArchive(dumpPath, row.dbName);

    // Upload: exactly one file in its own directory, the shape rsyncPush takes.
    const uploadDir = join(scratch, 'upload');
    mkdirSync(uploadDir, { recursive: true });
    const localDump = join(uploadDir, 'pg.dump');
    copyFileSync(dumpPath, localDump);

    target = deps.targetExecutorFor
      ? await deps.targetExecutorFor(serverId)
      : await getExecutor(server, deps.resolvePrivateKey);

    // The caller's PASSWD home, never `$HOME` (BKP-F15 — see
    // backup-restore.ts's CALLER_HOME_CMD: the panel's unit sets a different
    // HOME than passwd records, and the two diverge on the panel's own host).
    const home = (await target.execShell(CALLER_HOME_CMD)).stdout.trim();
    if (!home.startsWith('/')) {
      throw new DatabaseServiceError(
        'STAGING_FAILED',
        `Не удалось определить домашний каталог на сервере (получено '${home}')`,
        502,
      );
    }
    const stagingName = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    remoteStaging = `${home}/${REMOTE_STAGING_DIRNAME}/${stagingName}`;

    if (server.isLocal) {
      await target.execShell(
        `mkdir -p ${shellQuote(remoteStaging)} && cp ${shellQuote(localDump)} ${shellQuote(remoteStaging)}/pg.dump`,
      );
    } else {
      await target.execShell(`mkdir -p ${shellQuote(remoteStaging)}`);
      const rsync = deps.rsync ?? rsyncPush;
      const ssh = await getSshTarget(server, deps.resolvePrivateKey);
      await rsync(ssh, uploadDir, remoteStaging);
    }

    // ─── The destructive step ──────────────────────────────────────────────
    //
    // The redirection is done by the CALLER's own unprivileged shell, and the
    // helper only ever sees bytes on stdin. That is the whole reason the panel
    // does not need — and must not have — the right to name a file to a
    // privileged `pg_restore`.
    const apply = await target.execShell(
      `sudo ${shellQuote(helperPath())} --restore ${shellQuote(row.slug)} < ${shellQuote(
        `${remoteStaging}/pg.dump`,
      )}`,
      { timeout: APPLY_TIMEOUT_MS, allowNonZero: true },
    );
    const reply = parseJsonLine(apply.stdout);
    if (apply.exitCode !== 0 || reply.ok !== true) {
      throw new DatabaseServiceError(
        'HELPER_FAILED',
        typeof reply.error === 'string'
          ? reply.error
          : `fd-db --restore завершился с кодом ${apply.exitCode}: ${
              (apply.stderr || apply.stdout).trim().split('\n').slice(-3).join(' ') ||
              'без сообщения'
            }`,
        502,
      );
    }

    const ignoredErrors = typeof reply.ignoredErrors === 'number' ? reply.ignoredErrors : 0;
    console.log(
      `[database-restore] ${row.dbName}: restored from ${resolved} (${bytes} bytes, ignored=${ignoredErrors})`,
    );
    return { ok: true, snapshotId: resolved, dbName: row.dbName, bytes, ignoredErrors };
  } finally {
    pgRestoreInFlight = false;
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    // Staging holds an UNENCRYPTED copy of a client's database — best-effort,
    // but never skipped.
    if (remoteStaging && target) {
      try {
        await target.execShell(`rm -rf ${shellQuote(remoteStaging)}`);
      } catch (err) {
        console.warn(
          `[database-restore] failed to remove staging ${remoteStaging}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }
}

/**
 * The restored dump inside the scratch. restic reproduces absolute paths under
 * `--target`, so it lands at
 * `<scratch>/var/lib/frostdeploy-backup/staging/<instance>.XXXXXX/pg/<slug>.dump`
 * — and the middle component is random, hence the scan.
 */
function findRestoredDump(scratch: string, slug: string): string | null {
  const stagingParent = join(scratch, AGENT_STATE_DIR.replace(/^\//, ''), 'staging');
  let entries: string[];
  try {
    entries = readdirSync(stagingParent);
  } catch {
    return null;
  }
  for (const entry of entries) {
    const candidate = join(stagingParent, entry, 'pg', `${slug}.dump`);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* not this staging dir */
    }
  }
  return null;
}

/**
 * Refuse anything that is not a `pg_dump -Fc` archive, BEFORE `--clean` runs.
 *
 * Cheap and worth it: this is the analogue of `validateSqliteFile` on the
 * granular path. A zero-byte or truncated file reaching `pg_restore` would
 * empty the database and then fail to fill it — the one outcome this whole
 * subsystem exists to avoid (the same reasoning that put `set -o pipefail` on
 * the dump path, review I2).
 */
function assertCustomFormatArchive(path: string, dbName: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const head = Buffer.alloc(PGDMP_MAGIC.length);
    const read = readSync(fd, head, 0, head.length, 0);
    if (read !== head.length || head.toString('latin1') !== PGDMP_MAGIC) {
      throw new DatabaseServiceError(
        'DUMP_CORRUPT',
        `Дамп базы ${dbName} в снимке не похож на архив pg_dump -Fc — восстановление отменено, база НЕ тронута.`,
        502,
      );
    }
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** The helper's answer: one line of JSON, possibly after other output. */
function parseJsonLine(stdout: string): Record<string, unknown> {
  const line = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
    .pop();
  if (!line) return {};
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
