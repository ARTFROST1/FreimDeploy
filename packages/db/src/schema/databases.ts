import { sqliteTable, text, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { projects } from './projects';
import { servers } from './servers';
import { randomHex } from '../utils';

/**
 * One managed database per project (task П6, «БД как сервис», миграция `0029`).
 *
 * ONE per project is a schema fact, not a policy the service enforces:
 * `project_id` is UNIQUE. The MVP question a client asks is "give my site a
 * Postgres", not "give my site three of them", and a unique column makes the
 * second `POST` a 409 in the database rather than a race the route has to win.
 * Widening this later is a migration that drops the unique index — narrowing
 * it after the fact would be a data migration nobody can do safely.
 *
 * `serverId` is denormalised from `projects.server_id` deliberately: the row
 * records where the database was ACTUALLY created, and a project moved to
 * another server later must not make the panel look for `fdb_<slug>` on a host
 * that never had it. (Moving a project between servers is not implemented; the
 * column is what would make it debuggable when it is.)
 *
 * `slug` is the same idea and the one that actually enforces it (review I6):
 * `fd-db` takes a SLUG and derives the names itself, so as long as the panel
 * passed `project.name` at call time, renaming a project silently retargeted
 * every later `--drop`/`--dump` at `fdb_<новое-имя>` — a database belonging to
 * nobody, or to whoever took the old name. The slug this row was created with
 * is recorded here and is the ONLY thing ever sent to the helper afterwards.
 * `dbName`/`dbUser` are stored for the same reason and are what the panel
 * SHOWS; the helper never receives them, so the two can never disagree about
 * which database is meant.
 *
 * `passwordEnc` is AES-256-GCM under ENCRYPTION_KEY (db.md invariant 5) — and
 * it is in `server/scripts/reencrypt.ts` from the same commit, because a
 * secret column the rotation does not know about stops opening after the first
 * key change, silently (the class of miss the П3 review found for
 * `github_apps`).
 *
 * `status` is a lifecycle, not a health check: `creating` → `ready`, `error`
 * when the helper refused, `dropping` while the delete is in flight. Live
 * reachability is a question for `fd-db --status`, which asks Postgres.
 */
export const databases = sqliteTable(
  'databases',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => randomHex(8)),
    /** UNIQUE — one project, one database (MVP). */
    projectId: text('project_id')
      .notNull()
      .unique()
      .references(() => projects.id, { onDelete: 'cascade' }),
    serverId: text('server_id')
      .notNull()
      .references(() => servers.id),
    /**
     * The project slug this database was created FOR — frozen at creation and
     * the only value ever handed to `scripts/fd-db`. Not a copy of
     * `projects.name`: that one can change.
     */
    slug: text('slug').notNull(),
    /** Only postgres today; the column exists so a second engine is a value, not a table. */
    engine: text('engine', { enum: ['postgres'] })
      .notNull()
      .default('postgres'),
    dbName: text('db_name').notNull(),
    dbUser: text('db_user').notNull(),
    /** Encrypted with `server/src/lib/crypto.ts` — never plaintext. */
    passwordEnc: text('password_enc').notNull(),
    status: text('status', { enum: ['creating', 'ready', 'error', 'dropping'] })
      .notNull()
      .default('creating'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [index('idx_databases_server').on(table.serverId)],
);
