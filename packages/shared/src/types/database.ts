/**
 * API-facing types for the managed database (task П6, «БД как сервис»).
 * Kept in lockstep with `packages/db/src/schema/databases.ts` BY HAND — there
 * is no codegen (docs/map/db.md invariant 4).
 *
 * Note what is NOT here: the password. `passwordEnc` never leaves the server
 * as a column; the one place a plaintext credential reaches the panel is the
 * project's `DATABASE_URL` env var, which goes through the existing
 * one-key-at-a-time reveal (`GET /:id/env/reveal`) like every other secret.
 */

export type DatabaseEngine = 'postgres';

export type ManagedDatabaseStatus = 'creating' | 'ready' | 'error' | 'dropping';

/** One row of `databases`, as returned by `GET /api/projects/:id/database`. */
export interface ManagedDatabase {
  id: string;
  projectId: string;
  serverId: string;
  /**
   * The slug this database was created for, frozen at creation — renaming the
   * project does not move it (review I6). Exposed because the UI explains
   * where the name came from, and a mismatch with the project's current name
   * is exactly the thing worth showing.
   */
  slug: string;
  engine: DatabaseEngine;
  dbName: string;
  dbUser: string;
  status: ManagedDatabaseStatus;
  createdAt: string;
  updatedAt: string;
}

/**
 * Live answer from `fd-db --status` on the host: is the server up, and does
 * the database actually exist there. Separate from `ManagedDatabase.status`
 * on purpose — that one is a lifecycle the panel wrote down, this one is what
 * Postgres says right now, and the interesting bug is when they disagree.
 */
export interface ManagedDatabaseHealth {
  ready: boolean;
  exists: boolean;
  /**
   * `SHOW listen_addresses` of the CLUSTER, verbatim (§3.19) — `'localhost'`,
   * `'*'`, a comma-list, whatever is really configured. `null` means the
   * question was not answered: the server was down, or the host still carries a
   * helper older than this field. Deliberately not defaulted to `'localhost'`:
   * "we did not ask" must never read as "we checked and it is safe".
   */
  listenAddresses: string | null;
}

/**
 * Why a delete left `DATABASE_URL` alone: `'foreign'` — its value no longer
 * points at the database that was just dropped (the owner repointed it),
 * `'unreadable'` — nobody could decrypt it, so the panel refused to guess.
 * `null` — it was removed, or never existed.
 */
export type DatabaseEnvKeptReason = 'foreign' | 'unreadable' | null;

/**
 * `DELETE /api/projects/:id/database` — the outcome AND the sentence that goes
 * with it.
 *
 * `warning` is the load-bearing field (§3.33а): the deletion has already
 * happened by the time any of these are known, so nothing here can be reported
 * as an error — a `DATABASE_URL` left in place (review M8) and a backup agent
 * that was not told the database is gone (QA F-21, it will try to dump it every
 * night) both arrive as text to SAY. A panel that shows a fixed "Удалено" and
 * drops this field turns two real problems into silence.
 */
export interface DeleteDatabaseResult {
  deleted: boolean;
  envKept: boolean;
  envKeptReason: DatabaseEnvKeptReason;
  /** Russian, shown once next to the success toast; `null` when there is nothing to add. */
  warning: string | null;
}

/**
 * `POST /api/projects/:id/database/password` (§3.17) — the outcome of a
 * password rotation.
 *
 * `warning` is never `null` here, unlike the delete: a rotation ALWAYS has
 * something to say. The running process is still holding the connection it
 * opened with the old credentials, so "пароль сменён" and "сайт уже ходит с
 * новым" are different facts, and reading the first as the second is how an
 * owner finds out at the next restart.
 */
export interface RotateDatabasePasswordResult {
  rotated: boolean;
  envKept: boolean;
  envKeptReason: DatabaseEnvKeptReason;
  warning: string;
}

/**
 * `POST /api/projects/:id/database/restore/dry-run` (§3.18) — is this
 * database's dump in that snapshot at all.
 *
 * The question is not academic: a snapshot taken before the database was
 * created contains no `pg/<slug>.dump`, and finding that out AFTER
 * `pg_restore --clean` means an emptied database and nothing to fill it with.
 */
export interface PgRestorePlan {
  /** The snapshot actually chosen — `latest` is resolved inside the sites layer. */
  snapshotId: string;
  slug: string;
  dbName: string;
  found: boolean;
  bytes: number;
}

/** `POST /api/projects/:id/database/restore` (§3.18) — what actually happened. */
export interface PgRestoreResult {
  ok: boolean;
  snapshotId: string;
  dbName: string;
  bytes: number;
  /**
   * `pg_restore` reached the end but skipped this many statements — part of the
   * data is there and part is not. Named as a number rather than folded into a
   * boolean, because "restored with seven skips" is a state somebody will ask
   * about a month later.
   */
  ignoredErrors: number;
  /** Russian, always non-empty: even a clean restore needs the site restarted. */
  warning: string;
}

/** `POST /api/projects/:id/database` — the row plus what the panel should say about it. */
export interface CreateDatabaseResult {
  database: ManagedDatabase;
  /** The env var the panel just injected (name only — the value is a secret). */
  envKey: string;
  /**
   * Human-readable, Russian, shown once: the variable is in the project's env
   * set but the running process still has the old environment. `env-stale`
   * shows the same fact on the project page until the next deploy.
   */
  warning: string;
}
