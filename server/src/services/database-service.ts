import { randomBytes } from 'node:crypto';
import { PassThrough, type Readable } from 'node:stream';
import { eq } from 'drizzle-orm';
import { databases, projects, servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import {
  DATABASE_URL_KEY,
  PROJECT_DB_SLUG_RE,
  databaseNamesFor,
  listenAddressesWarning,
  type ManagedDatabase,
  type ManagedDatabaseHealth,
} from '@fd/shared';
import { getExecutor, type PrivateKeyResolver } from '../lib/executor/index.js';
import type { Executor } from '../lib/executor/types.js';
import { encrypt, decrypt } from '../lib/crypto.js';
import { getEncryptionKey, getFallbackEncryptionKeys } from './settings-service.js';
import {
  upsertProjectEnvVar,
  removeProjectEnvVar,
  getProjectEnvVars,
  getDecryptedEnvVar,
} from './project-service.js';

/**
 * Managed PostgreSQL for one project (task П6, «БД как сервис»).
 *
 * The panel does not run Postgres and does not speak the wire protocol: every
 * privileged action goes through ONE validating root helper over SSH
 * (`scripts/fd-db`), the same shape as every other privileged action in this
 * codebase. This module is therefore mostly about ORDER and about what happens
 * when a step fails — the helper owns the safety of the arguments.
 */

/**
 * The env var a project gets pointed at its database.
 *
 * Определён в `@fd/shared` (`constants/platform-env.ts`), а не здесь: тот же
 * список читает панель, чтобы предупредить об импорте `.env` с чужим
 * `DATABASE_URL` ДО сохранения, а не отказом 409 `ENV_KEY_TAKEN` потом
 * (дефект A3). Ре-экспорт — чтобы вызывающие внутри сервера не меняли импорт.
 */
export { DATABASE_URL_KEY };

/**
 * Russian, shown once after creation. `env-stale` keeps saying the same thing
 * on the project page until the next deploy, so this is a nudge, not the only
 * signal.
 */
export const ENV_APPLIES_NEXT_DEPLOY =
  'Переменная DATABASE_URL добавлена в окружение проекта — она применится со следующим деплоем.';

/**
 * Said out loud when the backup agent could not be told about this database
 * (QA F-21). The point of the sentence is that the owner must not be able to
 * read "Создано" as "и в бэкапе тоже": the snapshot would keep saving
 * `shared/.env` — the connection string WITH the password — while the data it
 * points at stays outside every snapshot until somebody re-provisions.
 */
export const BACKUP_SYNC_FAILED =
  'Бэкап-агент сервера НЕ узнал про эту базу — ночной снимок её не включит. Нажмите «Настроить…» для сервера на странице бэкапов, чтобы перепровижинить агента.';

/**
 * Push the server's `PG_DATABASES` to its backup agent right now (QA F-21).
 *
 * Best-effort BY CONTRACT, and the contract is the whole point: the database
 * itself is already created (or already dropped) by the time this runs, so a
 * throw here would report a failure for an operation that succeeded. Returns
 * the warning to show the owner, or `null` when there is nothing to say —
 * including the "backups were never configured on this server" case, which is
 * not a problem and must not look like one.
 *
 * The dynamic import breaks a module cycle (`backup-provision.ts` imports
 * `serverPgDatabaseSlugs` from this file) — the same device
 * `provisionBackupAgent` already uses for `backup-seal.ts`.
 */
async function syncBackupAgentDatabases(
  db: DbClient,
  serverId: string,
  resolvePrivateKey: PrivateKeyResolver,
  context: string,
): Promise<string | null> {
  try {
    const { syncServerPgDatabases } = await import('./backup-provision.js');
    const result = await syncServerPgDatabases(db, serverId, resolvePrivateKey);
    if (result.synced) {
      console.log(
        `[database] ${context}: backup agent PG_DATABASES updated (${
          result.slugs.join(',') || 'пусто'
        })`,
      );
    }
    return null;
  } catch (err) {
    console.error(`[database] ${context}: could not update the backup agent's PG_DATABASES:`, err);
    return BACKUP_SYNC_FAILED;
  }
}

/**
 * Path of the `fd-db` root helper on a target host.
 *
 * Exported because the managed-database RESTORE (§3.18, `database-restore.ts`)
 * builds its own invocation — it redirects a dump file into the helper's stdin
 * with the caller's own unprivileged shell, which `runHelper` (argv-only) has
 * no way to express. One source for the path, so a host that overrides it
 * overrides it for both.
 */
export function helperPath(): string {
  // Overridable only for tests; sudoers pins the real path (see
  // scripts/harden-host.sh section 8c).
  return process.env.FD_DB_HELPER || '/usr/local/lib/frostdeploy/fd-db';
}

/** The row shape the API hands out: everything except the password. */
export function toDatabaseDto(row: typeof databases.$inferSelect): ManagedDatabase {
  return {
    id: row.id,
    projectId: row.projectId,
    serverId: row.serverId,
    slug: row.slug,
    engine: row.engine,
    dbName: row.dbName,
    dbUser: row.dbUser,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function getDatabaseRow(db: DbClient, projectId: string) {
  return db.select().from(databases).where(eq(databases.projectId, projectId)).get() ?? null;
}

export function getDatabase(db: DbClient, projectId: string): ManagedDatabase | null {
  const row = getDatabaseRow(db, projectId);
  return row ? toDatabaseDto(row) : null;
}

/** Every managed database on one server — what the backup agent has to dump. */
export function listServerDatabases(db: DbClient, serverId: string) {
  return db.select().from(databases).where(eq(databases.serverId, serverId)).all();
}

/**
 * The `PG_DATABASES` value for one server's backup agent: the SLUGS whose
 * managed database must go into the nightly snapshot.
 *
 * Reads the STORED slug, not `projects.name` through a join (review I6): the
 * agent hands each value to `fd-db --dump`, which derives `fdb_<slug>` itself,
 * so a renamed project would have the agent dumping a database that does not
 * exist while the real one silently stopped being backed up.
 *
 * `ready` only: a row still in `creating` has no database behind it yet, and a
 * row in `dropping` is on its way out — either would just produce a nightly
 * warning. Sorted so a re-provision with the same set produces byte-identical
 * config and the helper's "wrote …" line stops being noise.
 */
export function serverPgDatabaseSlugs(db: DbClient, serverId: string): string[] {
  return db
    .select({ slug: databases.slug, status: databases.status })
    .from(databases)
    .where(eq(databases.serverId, serverId))
    .all()
    .filter((r) => r.status === 'ready' && PROJECT_DB_SLUG_RE.test(r.slug))
    .map((r) => r.slug)
    .sort();
}

/**
 * 48 hex characters (24 random bytes).
 *
 * Hex, not base64url, and that is not laziness: this password travels through
 * a psql meta-command (`\set pw …`, where a backquote runs a shell and a colon
 * interpolates another variable) AND through a URL (`postgres://user:pw@…`,
 * where '/', '@', '?' and '#' all mean something). Hex is safe in both by
 * construction — it contains none of those characters — so neither leg needs
 * an escaping rule that could be got wrong. (`scripts/fd-db`'s PASSWORD_RE is
 * wider than hex but excludes the same characters, review M2.)
 * 192 bits of entropy is well past anything that matters here.
 */
export function generateDbPassword(): string {
  return randomBytes(24).toString('hex');
}

/** `postgres://user:password@127.0.0.1:5432/dbname` — loopback only, always. */
export function buildDatabaseUrl(user: string, password: string, dbName: string): string {
  // 127.0.0.1: the database is for the site that shares the host, and a
  // managed Postgres reachable from outside is an attack surface nobody asked
  // for. Postgres' own default (`listen_addresses = localhost`) agrees; this
  // URL states it rather than relying on it.
  return `postgres://${user}:${password}@127.0.0.1:5432/${dbName}`;
}

function loadServer(db: DbClient, serverId: string): typeof servers.$inferSelect {
  const server = db.select().from(servers).where(eq(servers.id, serverId)).get();
  if (!server) throw new DatabaseServiceError('SERVER_NOT_FOUND', 'Сервер не найден', 404);
  return server;
}

/**
 * Everything an EXISTING database needs to be acted on: its row, its server
 * and its slug — all three from the `databases` row, none from `projects`
 * (review I6).
 *
 * That is the whole point. The old code re-derived the slug from
 * `project.name` on every call, so renaming a project pointed the next
 * `--drop`/`--dump`/`--status` at `fdb_<новое-имя>` — a database that does not
 * exist, or worse, one belonging to whoever took the old name. The row records
 * what was created; the row is what gets acted on.
 */
function loadExisting(
  db: DbClient,
  projectId: string,
): { row: typeof databases.$inferSelect; server: typeof servers.$inferSelect } {
  const row = getDatabaseRow(db, projectId);
  if (!row) throw new DatabaseServiceError('NOT_FOUND', 'У проекта нет базы данных', 404);
  return { row, server: loadServer(db, row.serverId) };
}

/** Project + server + a slug validated for CREATION (the one place it comes from the name). */
function loadForCreate(
  db: DbClient,
  projectId: string,
): { project: typeof projects.$inferSelect; server: typeof servers.$inferSelect; slug: string } {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) throw new DatabaseServiceError('PROJECT_NOT_FOUND', 'Проект не найден', 404);
  const slug = project.name;
  if (!PROJECT_DB_SLUG_RE.test(slug)) {
    // The helper would refuse this too; refusing here means the owner reads a
    // sentence instead of a shell diagnostic from the far end of an SSH pipe.
    throw new DatabaseServiceError(
      'INVALID_SLUG',
      `Имя проекта «${slug}» нельзя превратить в имя базы (ожидается ${PROJECT_DB_SLUG_RE.source})`,
      400,
    );
  }
  return { project, server: loadServer(db, project.serverId), slug };
}

/**
 * Why `DATABASE_URL` was left in place by a delete: it now points somewhere
 * else, or it could not be decrypted at all. `null` when it was removed (or
 * never existed).
 */
export type EnvKeptReason = 'foreign' | 'unreadable' | null;

/** The `DATABASE_URL` this row implies, decrypted. */
function urlFor(row: typeof databases.$inferSelect): string {
  // Fallback keys included: during a key rotation half the rows are still on
  // the old key, and a project that could not be redeployed for those minutes
  // would be a self-inflicted outage.
  const password = decrypt(row.passwordEnc, getEncryptionKey(), getFallbackEncryptionKeys());
  return buildDatabaseUrl(row.dbUser, password, row.dbName);
}

export class DatabaseServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    /**
     * A shell command the OWNER can run to get past this failure (§3.32).
     *
     * Only the `--ensure` refusals set it, and only because those are the two
     * failures where the panel is structurally unable to do the work itself:
     * apt cannot write inside the panel unit's mount namespace. The route
     * hands it to the UI in `error.details.command`, and the card renders it
     * with a copy button — a paragraph in a toast is not an actionable
     * refusal, it is a paragraph the owner has to select with a mouse.
     */
    readonly command?: string,
  ) {
    super(message);
    this.name = 'DatabaseServiceError';
  }
}

/**
 * The helper answers with ONE line of JSON on stdout — but not necessarily the
 * only line (`runuser` and friends can print before it), which is why every
 * caller takes the LAST one. Never throws: a helper that succeeded and printed
 * something unparseable has still done the work, and treating that as a failure
 * would roll back a database that exists.
 */
function parseHelperJson(stdout: string): Record<string, unknown> {
  try {
    const line = stdout.trim().split('\n').pop() ?? '{}';
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * `listen_addresses` as the helper reported it, or `null` (§3.19).
 *
 * `null` is the answer for BOTH "the server did not say" and "this host runs a
 * helper older than the field": the panel and the helper update separately, and
 * a missing field must not be read as a loopback-only cluster. `classify…`
 * turns that null into `'unknown'`, i.e. silence — never reassurance.
 */
function reportedListenAddresses(stdout: string): string | null {
  const value = parseHelperJson(stdout).listen_addresses;
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** One `sudo fd-db …` call, with the helper's stderr folded into the error. */
async function runHelper(
  executor: Executor,
  args: string[],
  opts: { stdin?: string; timeout?: number } = {},
): Promise<string> {
  const result = await executor.exec('sudo', [helperPath(), ...args], {
    stdin: opts.stdin,
    allowNonZero: true,
    timeout: opts.timeout ?? 120_000,
  });
  if (result.exitCode !== 0) {
    // §3.32: the helper marks the failures the owner can actually act on with
    // a code AND the command that gets past them. When it did, that answer is
    // strictly better than the generic one below — it keeps the помощь the
    // helper wrote instead of re-wrapping it as "exited with code 1", and it
    // is what turns a wall of text into a button.
    const failure = parseHelperJson(result.stdout);
    if (typeof failure.code === 'string' && typeof failure.error === 'string') {
      throw new DatabaseServiceError(
        failure.code,
        failure.error,
        502,
        typeof failure.command === 'string' ? failure.command : undefined,
      );
    }
    throw new DatabaseServiceError(
      'HELPER_FAILED',
      `fd-db ${args[0]} завершился с кодом ${result.exitCode}: ${
        (result.stderr || result.stdout).trim().split('\n').slice(-3).join(' ') || 'без сообщения'
      }`,
      502,
    );
  }
  return result.stdout;
}

/**
 * Create the role + database for a project and point the project at it.
 *
 * Order matters and is deliberate:
 *
 *   1. the row is written FIRST, as `creating`. A crash between the helper
 *      call and the bookkeeping would otherwise leave a database on the host
 *      that the panel does not know about — invisible, unbillable, undeletable
 *      from the UI. A row in `creating` is the opposite kind of leftover: the
 *      panel shows it and the owner can delete it.
 *   2. `--ensure` then `--create`. Ensure is idempotent and cheap after the
 *      first time (`command -v psql`), so it runs on every creation rather
 *      than being remembered in a flag that can go stale when somebody
 *      reinstalls a host.
 *   3. the env var LAST, once the database really exists. A `DATABASE_URL`
 *      pointing at a database that failed to appear would take the site down
 *      on its next deploy — the failure would spread from "the button did not
 *      work" to "the site is broken".
 *
 * A failure at 2 rolls the row back (`ROLLBACK` below), so a retry is a clean
 * retry rather than a 409 against a row that never became anything.
 */
export async function createDatabase(
  db: DbClient,
  projectId: string,
  resolvePrivateKey: PrivateKeyResolver,
): Promise<{ database: ManagedDatabase; envKey: string; warning: string }> {
  const { project, server, slug } = loadForCreate(db, projectId);

  if (getDatabaseRow(db, projectId)) {
    throw new DatabaseServiceError('ALREADY_EXISTS', 'У проекта уже есть база данных', 409);
  }

  // Somebody else's DATABASE_URL (review M8). With no row of ours, any
  // existing variable was set by hand — an external Postgres, a Supabase URL,
  // a Neon connection string. Overwriting it would point a working site at an
  // empty local database on its next deploy, and the owner would read
  // "Создано" as the cause of an outage they did not connect to this button.
  // Refuse BEFORE provisioning anything, so the fix is a decision, not a
  // recovery.
  if (getProjectEnvVars(db, projectId).some((v) => v.key === DATABASE_URL_KEY)) {
    throw new DatabaseServiceError(
      'ENV_KEY_TAKEN',
      `В окружении проекта уже есть переменная ${DATABASE_URL_KEY} — удалите или переименуйте её, иначе создание базы перезапишет чужую строку подключения`,
      409,
    );
  }

  const { dbName, dbUser } = databaseNamesFor(slug);
  const password = generateDbPassword();

  const row = db
    .insert(databases)
    .values({
      projectId,
      serverId: server.id,
      slug,
      engine: 'postgres',
      dbName,
      dbUser,
      passwordEnc: encrypt(password, getEncryptionKey()),
      status: 'creating',
    })
    .returning()
    .get();

  let listenAddresses: string | null = null;
  try {
    const executor = await getExecutor(server, resolvePrivateKey);
    // Installing postgresql can take a while on a cold host — apt, not psql.
    const ensured = await runHelper(executor, ['--ensure'], { timeout: 600_000 });
    // §3.19: the answer to "does this cluster listen only on loopback" is only
    // available here, because `--ensure` is the one verb that talks to the
    // cluster as a whole rather than to one database.
    listenAddresses = reportedListenAddresses(ensured);
    await runHelper(executor, ['--create', slug], { stdin: `${password}\n` });
  } catch (err) {
    // ROLLBACK: nothing on the host survived a failed --create (the helper is
    // one psql script with ON_ERROR_STOP), so the row must not survive either.
    db.delete(databases).where(eq(databases.id, row.id)).run();
    throw err;
  }

  const ready = db
    .update(databases)
    .set({ status: 'ready', updatedAt: new Date().toISOString() })
    .where(eq(databases.id, row.id))
    .returning()
    .get();

  try {
    // Same service the env editor uses, so the env-stale marker moves and the
    // project page starts saying "применится со следующим деплоем" by itself.
    upsertProjectEnvVar(
      db,
      projectId,
      DATABASE_URL_KEY,
      buildDatabaseUrl(dbUser, password, dbName),
      { isSecret: true },
    );
  } catch (err) {
    // FULL rollback, not just a warning (review M9). A database that exists
    // with a `ready` row and no variable pointing at it is the worst of the
    // three possible outcomes: the owner is told it worked, the site cannot
    // reach it, and the next attempt hits the 409 above instead of fixing
    // anything. Undo the host side too, then report the real failure.
    try {
      const executor = await getExecutor(server, resolvePrivateKey);
      await runHelper(executor, ['--drop', slug]);
    } catch (dropErr) {
      // Best effort: the row is going away regardless, so a failed cleanup
      // must not replace the ACTUAL cause with a second, less useful one.
      console.error(
        `[database] ${project.name}: env injection failed AND the rollback drop failed — ${dbName} may be left on ${server.name}:`,
        dropErr,
      );
    }
    db.delete(databases).where(eq(databases.id, ready.id)).run();
    throw new DatabaseServiceError(
      'ENV_INJECTION_FAILED',
      `База создана, но переменную ${DATABASE_URL_KEY} записать не удалось — создание отменено: ${
        err instanceof Error ? err.message : String(err)
      }`,
      500,
    );
  }

  console.log(`[database] ${project.name}: managed postgres ${dbName} ready on ${server.name}`);

  // ─── The backup agent, right now — not at the next provisioning (QA F-21) ──
  //
  // Deliberately AFTER everything that can still be rolled back and OUTSIDE
  // that rollback: at this point the database exists, works and is wired into
  // the project, so "the agent could not be told" is a warning, never a reason
  // to undo a successful creation. The alternative the roadmap left open —
  // waiting for a manual re-provision — is what F-21 found live: green
  // backups, a real snapshot, and the database missing from it.
  const backupWarning = await syncBackupAgentDatabases(
    db,
    server.id,
    resolvePrivateKey,
    project.name,
  );

  return {
    database: toDatabaseDto(ready),
    envKey: DATABASE_URL_KEY,
    // §3.19 rides the same field as the backup warning, for the same reason:
    // the cluster was configured this way BEFORE the panel touched it, so
    // refusing to create would leave the owner without a database and without
    // an explanation. Something to say, never a reason to fail.
    warning: [ENV_APPLIES_NEXT_DEPLOY, backupWarning, listenAddressesWarning(listenAddresses)]
      .filter(Boolean)
      .join(' '),
  };
}

/**
 * Drop the database, the role and the env var pointing at them.
 *
 * The row goes to `dropping` first and is deleted only after the helper
 * succeeded: a `--drop` that fails half way (a backend that would not
 * terminate, SSH lost) leaves the panel able to try again, rather than
 * forgetting about a database that is still on the host.
 *
 * `envKept` says the variable was left alone; `envKeptReason` says why —
 * `'foreign'` (its value points somewhere else now) or `'unreadable'` (it
 * could not be decrypted at all). See the block at the end.
 */
export async function dropDatabase(
  db: DbClient,
  projectId: string,
  resolvePrivateKey: PrivateKeyResolver,
): Promise<{
  dropped: boolean;
  envKept: boolean;
  envKeptReason: EnvKeptReason;
  backupWarning: string | null;
}> {
  const existing = getDatabaseRow(db, projectId);
  if (!existing)
    return { dropped: false, envKept: false, envKeptReason: null, backupWarning: null };
  const { row, server } = loadExisting(db, projectId);

  db.update(databases)
    .set({ status: 'dropping', updatedAt: new Date().toISOString() })
    .where(eq(databases.id, row.id))
    .run();

  const executor = await getExecutor(server, resolvePrivateKey);
  // The STORED slug, never the project's current name (review I6).
  await runHelper(executor, ['--drop', row.slug]);

  db.delete(databases).where(eq(databases.id, row.id)).run();

  // The agent must ALSO be told when a database goes away (QA F-21): a slug
  // left in `PG_DATABASES` makes it try to dump something that no longer
  // exists every night, and a warning in every run is how a real one stops
  // being read. The row is already gone, so the recomputed list is correct.
  // Same rule as everything else below this line: it may not throw.
  const backupWarning = await syncBackupAgentDatabases(
    db,
    server.id,
    resolvePrivateKey,
    row.dbName,
  );

  // ─── The env var, and why nothing here may throw ──────────────────────────
  //
  // Remove the variable only if it is still OURS (review M8). Between creation
  // and deletion the owner may have repointed DATABASE_URL at an external
  // database — deleting the managed one should not then also delete the string
  // that keeps the site running. Compare the decrypted value against the URL
  // this row implies: equal → ours, delete it; different → leave it and say so.
  //
  // Everything below runs AFTER an irreversible drop and after the row is
  // gone, so a throw here does not "fail the operation" — it hides an
  // operation that already happened (re-review of М8). The panel would answer
  // 500, the audit entry would never be written, and the owner would be left
  // believing the database is still there. Two guards, both of them about that:
  //
  //   * fallback keys — `getDecryptedEnvVar` consults ENCRYPTION_KEY_OLD too,
  //     so a value sealed under the previous key during a rotation is still
  //     recognised as ours and cleaned up rather than treated as a stranger;
  //   * try/catch — and anything still unreadable (corrupt ciphertext, a key
  //     that is gone for good) counts as NOT ours. Conservative on purpose:
  //     deleting a variable whose contents nobody can read is a guess, and the
  //     wrong guess takes down a site with no way back. Keeping it is at worst
  //     a stale row the owner can delete in the env editor.
  let envKept = false;
  let envKeptReason: EnvKeptReason = null;
  let current: string | null = null;
  let ours: string;
  try {
    current = getDecryptedEnvVar(db, projectId, null, DATABASE_URL_KEY);
    // `urlFor` decrypts too (the row's own password), and it is inside the
    // same guard for the same reason: it runs after the drop.
    ours = urlFor(row);
  } catch (err) {
    // No secret material in the log line — just the fact that a decrypt failed.
    console.error(
      `[database] ${row.dbName}: DATABASE_URL could not be decrypted, leaving it in place: ${
        err instanceof Error ? err.message : 'unknown error'
      }`,
    );
    return { dropped: true, envKept: true, envKeptReason: 'unreadable', backupWarning };
  }
  if (current !== null) {
    if (current === ours) {
      // The URL now points at nothing; leaving it would make the next deploy
      // start a site that fails its first query instead of one that never had
      // a database.
      removeProjectEnvVar(db, projectId, DATABASE_URL_KEY);
    } else {
      envKept = true;
      envKeptReason = 'foreign';
    }
  }
  return { dropped: true, envKept, envKeptReason, backupWarning };
}

/**
 * Rotate the managed role's password (§3.17), and make the panel, the row and
 * the project's environment agree about it again.
 *
 * The helper has had `--set-password` since task П6; what was missing is the
 * bookkeeping around it, and the bookkeeping is the whole risk. After the
 * helper returns, the HOST holds a password nobody else knows: an exception
 * anywhere after that point leaves a database the panel cannot open and cannot
 * tell the owner the password of. So the order is:
 *
 *   1. remember the OLD password while it is still readable — it is the only
 *      thing that makes step 4 possible;
 *   2. `--set-password` with the new one;
 *   3. row + `DATABASE_URL` (through `upsertProjectEnvVar`, the SAME path the
 *      env editor and creation use, so `env-stale` moves by itself and the
 *      panel honestly says "применится со следующим деплоем");
 *   4. if 3 fails: put the OLD password back on the host and leave the row as
 *      it was. Same reasoning as the full rollback in `createDatabase` (review
 *      M9) — a half-applied rotation is worse than no rotation, because the
 *      owner is told it worked.
 *
 * `DATABASE_URL` is only rewritten when it is still OURS (review M8): between
 * creation and now the owner may have repointed it at an external database, and
 * overwriting that would point a working site at the wrong one.
 *
 * What deliberately does NOT happen here: `syncServerPgDatabases`. The backup
 * agent's list is SLUGS, and rotation changes no slug; the agent has not used
 * this password since §6.23 (it enters Postgres as its own peer-authenticated
 * role `fd-backup`, with no password on disk at all). Calling the sync would be
 * a pointless SSH round-trip that can only fail.
 */
export async function rotateDatabasePassword(
  db: DbClient,
  projectId: string,
  resolvePrivateKey: PrivateKeyResolver,
): Promise<{ envKept: boolean; envKeptReason: EnvKeptReason }> {
  const { row, server } = loadExisting(db, projectId);

  // Read the old password BEFORE anything changes. Unreadable (a half-finished
  // ENCRYPTION_KEY rotation) is not a reason to refuse — the whole point of
  // this button may be to get out of that state — but it does mean step 4
  // cannot restore anything, and the caller is told so.
  let previous: string | null = null;
  let previousUrl: string | null = null;
  try {
    previous = decrypt(row.passwordEnc, getEncryptionKey(), getFallbackEncryptionKeys());
    previousUrl = buildDatabaseUrl(row.dbUser, previous, row.dbName);
  } catch {
    console.warn(
      `[database] ${row.dbName}: the stored password could not be decrypted — rotating anyway, but a failed rotation cannot be undone`,
    );
  }

  const password = generateDbPassword();
  const executor = await getExecutor(server, resolvePrivateKey);
  // The STORED slug, never the project's current name (review I6).
  await runHelper(executor, ['--set-password', row.slug], { stdin: `${password}\n` });

  // ─── Past this line the host holds the new password ────────────────────────
  let envKept = false;
  let envKeptReason: EnvKeptReason = null;
  try {
    db.update(databases)
      .set({
        passwordEnc: encrypt(password, getEncryptionKey()),
        updatedAt: new Date().toISOString(),
      })
      .where(eq(databases.id, row.id))
      .run();

    let current: string | null = null;
    try {
      current = getDecryptedEnvVar(db, projectId, null, DATABASE_URL_KEY);
    } catch {
      // Unreadable counts as NOT ours — the same conservative call
      // `dropDatabase` makes, and for the same reason: rewriting a variable
      // nobody can read is a guess, and the wrong guess takes down a site.
      envKept = true;
      envKeptReason = 'unreadable';
    }
    if (!envKept) {
      if (current === null || (previousUrl !== null && current === previousUrl)) {
        upsertProjectEnvVar(
          db,
          projectId,
          DATABASE_URL_KEY,
          buildDatabaseUrl(row.dbUser, password, row.dbName),
          { isSecret: true },
        );
      } else {
        envKept = true;
        envKeptReason = 'foreign';
      }
    }
  } catch (err) {
    if (previous !== null) {
      try {
        await runHelper(executor, ['--set-password', row.slug], { stdin: `${previous}\n` });
        db.update(databases)
          .set({ passwordEnc: row.passwordEnc, updatedAt: row.updatedAt })
          .where(eq(databases.id, row.id))
          .run();
      } catch (undoErr) {
        // Best effort: a failed undo must not replace the ACTUAL cause with a
        // second, less useful one — but it IS the worse state, so say it loudly.
        console.error(
          `[database] ${row.dbName}: password rotation failed AND could not be undone — the host now holds a password the panel does not:`,
          undoErr,
        );
      }
    }
    throw new DatabaseServiceError(
      'PASSWORD_ROTATION_FAILED',
      `Пароль на сервере сменён, но записать его в панель не удалось — смена отменена: ${
        err instanceof Error ? err.message : String(err)
      }`,
      500,
    );
  }

  console.log(`[database] ${row.dbName}: password rotated on ${server.name}`);

  return { envKept, envKeptReason };
}

/** `fd-db --status` — what Postgres says right now, not what the row remembers. */
export async function checkDatabaseHealth(
  db: DbClient,
  projectId: string,
  resolvePrivateKey: PrivateKeyResolver,
): Promise<ManagedDatabaseHealth> {
  const { row, server } = loadExisting(db, projectId);
  const executor = await getExecutor(server, resolvePrivateKey);
  const out = await runHelper(executor, ['--status', row.slug], { timeout: 30_000 });
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(out.trim().split('\n').pop() ?? '{}') as Record<string, unknown>;
  } catch {
    throw new DatabaseServiceError('HELPER_FAILED', 'fd-db --status вернул не JSON', 502);
  }
  return {
    ready: parsed.ready === true,
    exists: parsed.exists === true,
    // §3.19: asked LIVE rather than remembered from creation — a neighbour can
    // open the cluster to the world months later, and this is the only button
    // that ever asks the host about an existing database.
    listenAddresses: reportedListenAddresses(out),
  };
}

/** `<db>-<timestamp>.dump` — derived from the validated slug, so it is header-safe. */
function dumpFilename(dbName: string): string {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  return `${dbName}-${stamp}.dump`;
}

/**
 * A `pg_dump -Fc` archive, STREAMED (§3.20) — the panel never holds it.
 *
 * What this replaces: `dumpDatabase` below pulled the whole archive through the
 * panel's heap (`--dump | base64 | tr -d '\n'` → one `Buffer` → one
 * `ArrayBuffer` in the response). For the sites this platform hosts that was
 * merely wasteful; for a real database it is a way to OOM the panel — and the
 * panel is the thing that holds root SSH access to every managed server, so its
 * memory is not a per-project resource.
 *
 * Three things make the streaming version honest rather than just faster:
 *
 *   * **No base64.** The encoding existed only because `spawnCollect` decodes
 *     stdout as UTF-8 and would have replaced every invalid byte sequence with
 *     U+FFFD. `execStream` hands over the child's pipe undecoded, so the bytes
 *     are already exact and the 33% inflation goes away with the workaround.
 *   * **The failure is decided BEFORE the headers.** We wait for either the
 *     first byte or the process's exit: a helper that refuses (bad slug, no
 *     such database, sudo denied) fails before printing anything, so those
 *     stay ordinary 502s with a readable message, exactly as they were.
 *   * **A failure AFTER the first byte destroys the stream.** `pg_dump` dying
 *     mid-archive must not deliver a truncated file that looks complete — the
 *     same reasoning as the `set -o pipefail` this code used to need (review
 *     I2). Aborting a chunked response is how HTTP says "this download is not
 *     finished"; a browser reports it as a failed download.
 *
 * Requires `executor.execStream`, which both real transports provide (local and
 * SSH — see `types.ts`). The GUEST guard does not, and `dumpDatabase` below is
 * the documented fallback for it.
 */
export interface DatabaseDumpStream {
  filename: string;
  stream: Readable;
}

export async function openDatabaseDump(
  db: DbClient,
  projectId: string,
  resolvePrivateKey: PrivateKeyResolver,
  opts: { timeout?: number } = {},
): Promise<DatabaseDumpStream> {
  const { row, server } = loadExisting(db, projectId);
  const executor = await getExecutor(server, resolvePrivateKey);
  if (!executor.execStream) {
    throw new DatabaseServiceError(
      'STREAMING_UNSUPPORTED',
      'Этот сервер не поддерживает потоковый дамп',
      501,
    );
  }

  const running = executor.execStream('sudo', [helperPath(), '--dump', row.slug], {
    timeout: opts.timeout ?? 600_000,
  });

  const hasBytes = await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      running.stdout.off('readable', onReadable);
      resolve(value);
    };
    // `readable` fires at EOF too, hence the length check: an empty buffer here
    // means "nothing yet", not "here is your archive".
    const onReadable = (): void => {
      if (running.stdout.readableLength > 0) finish(true);
    };
    running.stdout.on('readable', onReadable);
    // The child is gone — whatever is buffered is all there will ever be.
    void running.done.then(() => finish(running.stdout.readableLength > 0));
  });

  if (!hasBytes) {
    const { exitCode, stderr } = await running.done;
    if (exitCode !== 0) {
      throw new DatabaseServiceError(
        'HELPER_FAILED',
        `fd-db --dump завершился с кодом ${exitCode}: ${
          stderr.trim().split('\n').slice(-3).join(' ') || 'без сообщения'
        }`,
        502,
      );
    }
    throw new DatabaseServiceError('EMPTY_DUMP', 'fd-db --dump вернул пустой дамп', 502);
  }

  // ─── Why the child's stdout is NOT handed over directly ────────────────────
  //
  // Because a truncated archive ends cleanly. When `pg_dump` dies half way its
  // stdout closes like any other finished stream, and a consumer piping that
  // straight into the response would send a normal, complete-looking HTTP body
  // — the exact failure `set -o pipefail` was added to stop on the buffered
  // path (review I2), reappearing one layer down.
  //
  // So the source is piped with `{ end: false }` into a stream WE close, and we
  // close it only once BOTH facts are in: the source ran out AND the process's
  // exit code is known. Exit 0 → end normally; anything else → destroy with an
  // error, which aborts the chunked response mid-flight. That is the only way
  // left to say "this download is not finished" after the 200 and the headers
  // have gone out.
  const out = new PassThrough();
  let sourceEnded = false;
  let exited: { exitCode: number; stderr: string } | null = null;
  let closed = false;

  const settleStream = (): void => {
    if (closed || !sourceEnded || !exited) return;
    closed = true;
    if (exited.exitCode === 0) {
      out.end();
      return;
    }
    console.error(
      `[database] ${row.dbName}: pg_dump failed mid-stream (exit ${exited.exitCode}): ${
        exited.stderr.trim().split('\n').slice(-3).join(' ') || 'без сообщения'
      }`,
    );
    out.destroy(new Error(`fd-db --dump завершился с кодом ${exited.exitCode}`));
  };

  running.stdout.pipe(out, { end: false });
  running.stdout.on('error', (err) => out.destroy(err));
  running.stdout.on('end', () => {
    sourceEnded = true;
    settleStream();
  });
  void running.done.then((result) => {
    exited = result;
    settleStream();
  });
  // The client hung up (closed the tab, lost the connection) before the archive
  // finished. Nothing is going to read the rest of it, and `pg_dump` on a
  // client's production server is not free — stop it.
  out.on('close', () => {
    if (!closed) running.cancel();
  });

  return { filename: dumpFilename(row.dbName), stream: out };
}

/**
 * A `pg_dump -Fc` archive of the project's database, as bytes.
 *
 * Base64 over the wire, because the transport is a command's stdout: the
 * executor decodes it as text, and a custom-format archive is binary — a UTF-8
 * round-trip would replace every invalid byte sequence with U+FFFD and hand
 * the owner a file `pg_restore` cannot read. Encoding on the host and decoding
 * here is the one thing that keeps the bytes intact.
 *
 * `base64 | tr -d '\n'` rather than `base64 -w0`: -w is GNU-only, and this
 * same code runs against the panel's own host through the local executor.
 *
 * `set -o pipefail` is what makes the exit code mean anything (review I2).
 * Without it the pipeline's status is `tr`'s, which is 0 whatever pg_dump did
 * — a database that vanished, a server that stopped mid-dump, or a helper that
 * refused the slug all produced exit 0 with a TRUNCATED archive, and the owner
 * downloaded a file that `pg_restore` would open and then fail to finish. A
 * partial backup that looks complete is the failure mode this whole subsystem
 * exists to avoid.
 *
 * ─── THE FALLBACK, not the main path (§3.20) ───────────────────────────────
 *
 * The whole archive passes through the panel's memory here — twice, counting
 * base64 — which is why `openDatabaseDump` above exists and is what the route
 * uses. This version survives for the ONE transport that cannot stream: the
 * guest `GuardedExecutor`, whose job is to inspect every command and which
 * therefore has no `execStream`. It is also the reason the base64/pipefail
 * machinery below has to stay exactly as it is: on this path `execShell` still
 * decodes stdout as text, and the exit code still belongs to `tr` without
 * `pipefail`.
 *
 * Do not add callers. Anything new should take the stream.
 */
export async function dumpDatabase(
  db: DbClient,
  projectId: string,
  resolvePrivateKey: PrivateKeyResolver,
  opts: { timeout?: number } = {},
): Promise<{ filename: string; data: Buffer }> {
  const { row, server } = loadExisting(db, projectId);

  const executor = await getExecutor(server, resolvePrivateKey);
  const result = await executor.execShell(
    `set -o pipefail; sudo ${helperPath()} --dump ${row.slug} | base64 | tr -d '\\n'`,
    { allowNonZero: true, timeout: opts.timeout ?? 600_000 },
  );
  if (result.exitCode !== 0) {
    throw new DatabaseServiceError(
      'HELPER_FAILED',
      `fd-db --dump завершился с кодом ${result.exitCode}: ${
        (result.stderr || '').trim().split('\n').slice(-3).join(' ') || 'без сообщения'
      }`,
      502,
    );
  }
  const data = Buffer.from(result.stdout.trim(), 'base64');
  if (data.length === 0) {
    throw new DatabaseServiceError('EMPTY_DUMP', 'fd-db --dump вернул пустой дамп', 502);
  }
  return { filename: dumpFilename(row.dbName), data };
}
