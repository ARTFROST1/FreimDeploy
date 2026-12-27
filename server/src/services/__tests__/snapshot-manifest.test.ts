import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';

import { buildManifest, verifyManifest } from '../snapshot-manifest.js';

/*
 * Task 2 upgrades `buildManifest` from task 1's honest-but-empty `db: []` to
 * the full contract: per-database integrity facts computed by actually
 * opening each `*.db` staged file. That means every `.db`-suffixed fixture
 * in these tests has to be a real SQLite file (better-sqlite3), not
 * arbitrary bytes — a fake "database" would fail its own quick_check now,
 * which is exactly the point (see snapshot-manifest.ts's header comment).
 */

let staging: string;

beforeEach(() => {
  staging = mkdtempSync(join(tmpdir(), 'fd-manifest-test-'));
});

function meta() {
  return { snapshotAt: '2026-08-15T00:00:00.000Z', skewSeconds: 0.42 };
}

/** A minimal real SQLite database with one row, for `.db`-suffixed fixtures. */
function makeDb(path: string, value: string): void {
  const db = new Database(path);
  db.exec('CREATE TABLE t (v TEXT)');
  db.prepare('INSERT INTO t (v) VALUES (?)').run(value);
  db.close();
}

/** A real SQLite database that also carries drizzle-orm's migration ledger,
 *  so `migrations_head` has something real to read — same table shape the
 *  migrator itself creates (id, hash, created_at), same ORDER BY. */
function makeDbWithMigrations(path: string, headHash: string): void {
  const db = new Database(path);
  db.exec('CREATE TABLE t (v TEXT)');
  db.exec(
    'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)',
  );
  db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
    'older-migration-hash',
    1000,
  );
  db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
    headHash,
    2000,
  );
  db.close();
}

describe('buildManifest', () => {
  it('writes manifest.json into the staging root', async () => {
    makeDb(join(staging, 'data.db'), 'seed');
    const manifest = await buildManifest(staging, meta());

    const onDisk = JSON.parse(readFileSync(join(staging, 'manifest.json'), 'utf8'));
    expect(onDisk).toEqual(manifest);
  });

  it('lists non-database staged files under `files`, with byte size and sha256', async () => {
    makeDb(join(staging, 'data.db'), 'seed');
    mkdirSync(join(staging, 'env'), { recursive: true });
    writeFileSync(join(staging, 'env', 'panel.env'), 'KEY=1');

    const manifest = await buildManifest(staging, meta());

    expect(manifest.files.map((f) => f.path)).toEqual(['env/panel.env']);
    const envEntry = manifest.files.find((f) => f.path === 'env/panel.env')!;
    expect(envEntry.bytes).toBe('KEY=1'.length);
    expect(envEntry.sha256).toBe(createHash('sha256').update('KEY=1').digest('hex'));
    // manifest.json itself never lists itself, and `.db` files never land in `files`.
    expect(manifest.files.map((f) => f.path)).not.toContain('manifest.json');
    expect(manifest.files.map((f) => f.path)).not.toContain('data.db');
  });

  it('lists every `*.db` staged file under `db`, with real integrity facts', async () => {
    makeDb(join(staging, 'data.db'), 'seed');
    mkdirSync(join(staging, 'portal'), { recursive: true });
    makeDbWithMigrations(join(staging, 'portal', 'portal.db'), 'head-migration-hash');

    const manifest = await buildManifest(staging, meta());

    expect(manifest.db.map((d) => d.path).sort()).toEqual(['data.db', 'portal/portal.db'].sort());

    const dataEntry = manifest.db.find((d) => d.path === 'data.db')!;
    expect(dataEntry.quick_check).toBe('ok');
    expect(dataEntry.page_count).toBeGreaterThan(0);
    expect(typeof dataEntry.user_version).toBe('number');
    // No __drizzle_migrations table in this fixture — null, not a guess.
    expect(dataEntry.migrations_head).toBeNull();
    expect(dataEntry.bytes).toBeGreaterThan(0);
    expect(dataEntry.sha256).toMatch(/^[0-9a-f]{64}$/);

    const portalEntry = manifest.db.find((d) => d.path === 'portal/portal.db')!;
    expect(portalEntry.quick_check).toBe('ok');
    // The last row by created_at, not the first inserted — the fixture seeds
    // an older row first specifically to catch an ORDER BY that got dropped.
    expect(portalEntry.migrations_head).toBe('head-migration-hash');
  });

  it('sets the fields the contract owes: version, scope, consistency, producer', async () => {
    makeDb(join(staging, 'data.db'), 'x');
    const manifest = await buildManifest(staging, meta());

    // §6.7: версия поднята вместе с появлением `latest_row_ts`.
    expect(manifest.manifest_version).toBe(2);
    expect(manifest.scope).toBe('platform');
    expect(manifest.snapshot_at).toBe('2026-08-15T00:00:00.000Z');
    expect(manifest.consistency).toEqual({
      latest_row_ts: null,
      order: 'db-then-files',
      skew_seconds: 0.42,
    });
    expect(manifest.producer.product).toBe('frostdeploy');
    expect(typeof manifest.producer.version).toBe('string');
    // FD_GIT_SHA is not set in the test environment.
    expect(manifest.producer.git_sha).toBeNull();
  });

  it(
    'computes a self-hash over the manifest content minus manifest_sha256 itself, ' +
      'so re-serializing the same content reproduces it',
    async () => {
      makeDb(join(staging, 'data.db'), 'x');
      const manifest = await buildManifest(staging, meta());

      expect(manifest.manifest_sha256).toMatch(/^[0-9a-f]{64}$/);

      // Different content (a different row value → different bytes/sha256 in
      // the `db` array) rebuilt into a fresh staging dir: the self-hash must
      // change, because it is derived from `db`/`files` (which embed each
      // file's own sha256), not just copied verbatim.
      const staging2 = mkdtempSync(join(tmpdir(), 'fd-manifest-test-'));
      makeDb(join(staging2, 'data.db'), 'y');
      const manifest2 = await buildManifest(staging2, meta());
      expect(manifest2.manifest_sha256).not.toBe(manifest.manifest_sha256);
      rmSync(staging2, { recursive: true, force: true });

      // Same content, rebuilt fresh, must reproduce the exact same self-hash —
      // this is the property verifyManifest relies on.
      const staging3 = mkdtempSync(join(tmpdir(), 'fd-manifest-test-'));
      makeDb(join(staging3, 'data.db'), 'x');
      const manifest3 = await buildManifest(staging3, meta());
      expect(manifest3.manifest_sha256).toBe(manifest.manifest_sha256);
      rmSync(staging3, { recursive: true, force: true });
    },
  );

  it('does not follow symlinks when enumerating staged files', async () => {
    writeFileSync(join(staging, 'payload.bin'), 'x');
    symlinkSync(join(staging, 'payload.bin'), join(staging, 'sneaky-link'));

    const manifest = await buildManifest(staging, meta());
    expect(manifest.files.map((f) => f.path)).toEqual(['payload.bin']);
  });

  it('throws instead of recording a corrupt `.db` file as a valid entry', async () => {
    // Not a real SQLite file at all — quick_check has nowhere honest to
    // report failure in a field typed as the literal 'ok', so buildManifest
    // must fail loudly rather than fabricate a passing entry.
    writeFileSync(join(staging, 'data.db'), 'not actually a database');

    await expect(buildManifest(staging, meta())).rejects.toThrow();
  });
});

describe('verifyManifest', () => {
  async function stageValidSnapshot(): Promise<void> {
    makeDb(join(staging, 'data.db'), 'seed');
    mkdirSync(join(staging, 'env'), { recursive: true });
    writeFileSync(join(staging, 'env', 'panel.env'), 'KEY=1');
    await buildManifest(staging, meta());
  }

  it('passes for a freshly built, untouched snapshot', async () => {
    await stageValidSnapshot();
    expect(await verifyManifest(staging)).toEqual({ ok: true });
  });

  it('fails when a manifest entry is missing on disk', async () => {
    await stageValidSnapshot();
    rmSync(join(staging, 'env', 'panel.env'));

    const result = await verifyManifest(staging);
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/missing on disk/);
  });

  it('tolerates an orphan file in staging that the manifest never mentions', async () => {
    await stageValidSnapshot();
    // Added AFTER the manifest was built — the manifest correctly says
    // nothing about it. Per the plan, this is not an error.
    writeFileSync(join(staging, 'straggler.txt'), 'unexpected but harmless');

    expect(await verifyManifest(staging)).toEqual({ ok: true });
  });

  it('fails when a listed file is substituted with different content of the same length', async () => {
    await stageValidSnapshot();
    const original = readFileSync(join(staging, 'env', 'panel.env'), 'utf8');
    const swapped = original
      .split('')
      .map((c) => (c === original[0] ? 'Z' : c))
      .join('');
    expect(swapped.length).toBe(original.length);
    writeFileSync(join(staging, 'env', 'panel.env'), swapped);

    const result = await verifyManifest(staging);
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/sha256 mismatch/);
  });

  it('fails when a listed file is truncated', async () => {
    await stageValidSnapshot();
    const original = readFileSync(join(staging, 'env', 'panel.env'), 'utf8');
    writeFileSync(join(staging, 'env', 'panel.env'), original.slice(0, 1));

    const result = await verifyManifest(staging);
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/size mismatch|sha256 mismatch/);
  });

  it('fails when manifest_sha256 itself has been tampered with', async () => {
    await stageValidSnapshot();
    const manifestPath = join(staging, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.manifest_sha256 = '0'.repeat(64);
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const result = await verifyManifest(staging);
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/manifest_sha256 mismatch/);
  });

  it('fails when manifest.json is missing entirely', async () => {
    makeDb(join(staging, 'data.db'), 'seed');
    const result = await verifyManifest(staging);
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/missing/);
  });
});

/**
 * §6.7: `latest_row_ts` — то, чем `skew_seconds` никогда не был.
 *
 * `skew_seconds` меряет T1−T0 внутри одного снятия, то есть отвечает
 * «согласован ли снимок сам с собой», и одинаково зелен и для сегодняшней
 * базы, и для копии, застрявшей на позапрошлом году. Ровно тот класс, что
 * BKP-F9: снимок был, был зелёным и не содержал актуальных данных.
 */
describe('buildManifest — latest_row_ts (§6.7)', () => {
  function dbWith(path: string, rows: { table: string; col: string; values: string[] }[]): void {
    const conn = new Database(path);
    for (const r of rows) {
      conn.exec(`CREATE TABLE ${r.table} (id INTEGER PRIMARY KEY, ${r.col} TEXT)`);
      const ins = conn.prepare(`INSERT INTO ${r.table} (${r.col}) VALUES (?)`);
      for (const v of r.values) ins.run(v);
    }
    conn.close();
  }

  it('берёт максимум по всем таблицам и колонкам, приводя к ISO', async () => {
    dbWith(join(staging, 'a.db'), [
      { table: 'jobs', col: 'created_at', values: ['2026-09-01T10:00:00.000Z'] },
      { table: 'projects', col: 'updated_at', values: ['2026-09-02T11:30:00.000Z'] },
    ]);

    const manifest = await buildManifest(staging, meta());

    expect(manifest.db[0]?.latest_row_ts).toBe('2026-09-02T11:30:00.000Z');
    expect(manifest.consistency.latest_row_ts).toBe('2026-09-02T11:30:00.000Z');
  });

  /**
   * Двух форматов времени в этой базе не избежать: пайплайн пишет ISO, а
   * `DEFAULT (datetime('now'))` — `YYYY-MM-DD HH:MM:SS`. Голый `MAX()` по
   * смеси выбирал бы ISO ВСЕГДА, потому что 'T' (0x54) больше пробела (0x20).
   */
  it('сравнивает по времени, а не лексикографически: SQLite-формат может победить ISO', async () => {
    dbWith(join(staging, 'a.db'), [
      { table: 'old_iso', col: 'created_at', values: ['2026-01-01T00:00:00.000Z'] },
      { table: 'new_sqlite', col: 'created_at', values: ['2026-09-02 11:30:00'] },
    ]);

    const manifest = await buildManifest(staging, meta());

    expect(manifest.db[0]?.latest_row_ts).toBe('2026-09-02T11:30:00.000Z');
  });

  it('null, когда датировать нечего — свежая установка это законно', async () => {
    dbWith(join(staging, 'a.db'), [{ table: 'settings', col: 'value', values: ['x'] }]);

    const manifest = await buildManifest(staging, meta());

    expect(manifest.db[0]?.latest_row_ts).toBeNull();
    expect(manifest.consistency.latest_row_ts).toBeNull();
  });

  it('пустая таблица с колонкой не занижает свежесть до null', async () => {
    dbWith(join(staging, 'a.db'), [
      { table: 'empty_one', col: 'created_at', values: [] },
      { table: 'live_one', col: 'created_at', values: ['2026-09-02T11:30:00.000Z'] },
    ]);

    const manifest = await buildManifest(staging, meta());

    expect(manifest.consistency.latest_row_ts).toBe('2026-09-02T11:30:00.000Z');
  });
});
