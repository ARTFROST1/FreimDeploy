import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { resolve, join } from 'node:path';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from './schema.js';

export function createDb(path: string): {
  db: BetterSQLite3Database<typeof schema>;
  sqlite: Database.Database;
} {
  const sqlite = new Database(path);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema });
  return { db, sqlite };
}

export type DbClient = BetterSQLite3Database<typeof schema>;

/**
 * Apply pending migrations on boot (mirrors the panel — see
 * packages/db/src/client.ts). The folder ships beside this module: under tsx
 * that is client-portal/src/db/migrations, in the bundled tarball it is
 * portal/migrations next to portal.js. Idempotent.
 */
export function runMigrations(db: BetterSQLite3Database<typeof schema>): void {
  migrate(db, { migrationsFolder: migrationsFolder() });
}

/**
 * Same fix as packages/db/src/client.ts — see the long note there.
 *
 * `portal/portal.js` finds `portal/migrations`, but `portal/tools/provision.js`
 * looked for `portal/tools/migrations` and threw
 * `Can't find meta/_journal.json file`. Provisioning a CMS client from the CLI
 * was therefore broken on every tarball install.
 */
function migrationsFolder(): string {
  const candidates = [
    resolve(import.meta.dirname, 'migrations'),
    resolve(import.meta.dirname, '..', 'migrations'),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'meta', '_journal.json'))) return dir;
  }
  throw new Error(
    `Migrations folder not found. Looked in:\n  ${candidates.join('\n  ')}\n` +
      `This usually means the release tarball is incomplete.`,
  );
}
