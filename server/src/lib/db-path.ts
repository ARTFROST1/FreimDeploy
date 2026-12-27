/**
 * Where the panel's SQLite database lives — decided in exactly one place.
 *
 * Two callers must agree on this or restore does not work at all: `index.ts`
 * opens the database (and swaps a staged restore in beside it), while
 * `routes/backups.ts` writes `<dbPath>.restore` for that swap to find. The
 * fallback was spelled out separately in both files, so a change to one of them
 * would have staged a restore next to a database nobody opens — a restore that
 * reports success, restarts the panel, and silently does nothing.
 *
 * A function rather than a constant: the value is read per call, so a test (or
 * a CLI tool) that sets DATABASE_PATH after this module is imported still gets
 * the path it asked for.
 */
export function panelDbPath(): string {
  return process.env.DATABASE_PATH || './data.db';
}
