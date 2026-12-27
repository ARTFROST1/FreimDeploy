import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import Database from 'better-sqlite3';

/**
 * Snapshot manifest — full contract (plan task 2).
 *
 * `db` now carries real per-database integrity facts (bytes, sha256,
 * quick_check, page_count, user_version, migrations_head), computed by
 * opening each `*.db` file found in staging read-only and running the same
 * pragmas `validateSqliteFile` (@fd/db) runs — this module does its own pass
 * rather than reusing that function's return value because
 * `validateSqliteFile` only reports pass/fail, not the numbers the manifest
 * needs to publish. A `.db` file that fails its own quick_check makes
 * `buildManifest` throw rather than record a corrupt entry — `quick_check`'s
 * type is the literal `'ok'`, there is no slot for a failure value, so a
 * failing check has nowhere honest to go but an exception. In practice this
 * should never fire: everything under `.db` in staging has already passed
 * `validateSqliteFile` inside `snapshotSqlite` before this ever runs.
 */
export interface SnapshotManifestFile {
  path: string;
  bytes: number;
  sha256: string;
}

export interface SnapshotManifestDb {
  path: string;
  bytes: number;
  sha256: string;
  quick_check: 'ok';
  page_count: number;
  user_version: number;
  /** Last `__drizzle_migrations.hash`, ordered by `created_at`; null if the
   *  table does not exist (a database drizzle-orm's migrator never touched). */
  migrations_head: string | null;
  /**
   * Самая свежая отметка времени, найденная в СТРОКАХ этой базы, в ISO —
   * `manifest_version: 2` (§6.7). `null`, когда искать нечего: у базы нет
   * колонок `created_at`/`updated_at` или все они пусты.
   *
   * Зачем поле вообще. До него единственной «проверкой свежести» дрилла был
   * допуск по `consistency.skew_seconds` — а это T1−T0 внутри одного снятия,
   * то есть проверка ВНУТРЕННЕЙ КОНСИСТЕНТНОСТИ снимка, и она одинаково
   * зелена и для сегодняшней базы, и для копии, застрявшей на позапрошлом
   * году. Ровно тот класс, что BKP-F9: снимок был, был зелёным и не содержал
   * актуальных данных.
   */
  latest_row_ts: string | null;
}

export interface SnapshotManifest {
  /**
   * `2` с §6.7: у записей `db[]` появилось `latest_row_ts`, и оно же
   * поднимается в `consistency`. Номер поднят, а не «поле просто добавлено»,
   * потому что читатели обязаны уметь отличить снимок, который про свежесть
   * НЕ ЗНАЛ, от снимка, который знает и говорит `null`. Первый — старый
   * формат, проверять нечего; второй — утверждение о содержимом.
   */
  manifest_version: 1 | 2;
  producer: { product: 'frostdeploy'; version: string; git_sha: string | null };
  snapshot_at: string;
  scope: 'platform';
  consistency: {
    order: 'db-then-files';
    skew_seconds: number;
    /** Максимум `db[].latest_row_ts` по всем базам снимка (§6.7); null — нечего. */
    latest_row_ts?: string | null;
  };
  db: SnapshotManifestDb[];
  files: SnapshotManifestFile[];
  /** sha256 of the canonical serialization of this object minus this field. */
  manifest_sha256: string;
}

export interface BuildManifestMeta {
  /** ISO timestamp of T0 — when the DB portion of the snapshot started. */
  snapshotAt: string;
  /** T1 - T0 in seconds — see spec §9.3 on why DB-then-files order is safe. */
  skewSeconds: number;
}

export type VerifyManifestResult = { ok: true } | { ok: false; reason: string };

const MANIFEST_FILENAME = 'manifest.json';

/** Best-effort read of the repo root package.json's `version`, walking up from
 *  this module's own location. Falls back to 'unknown' rather than throwing —
 *  a missing version string must never block a snapshot. Survives being
 *  called from the dev tree (tsx/vitest), a `tsc`-built `dist/`, and a bundle
 *  (checked: same relative depth as the built form). */
function producerVersion(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, 'package.json');
    try {
      const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === 'frostdeploy' && typeof pkg.version === 'string') {
        return pkg.version;
      }
    } catch {
      // not here, or not readable — keep walking up
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return 'unknown';
}

/** Deterministic key ordering so the same content always serializes to the
 *  same bytes — required for the self-hash to be reproducible. `files`/`db`
 *  are already produced in sorted-path order, so array order is stable too. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Streamed sha256 of a file on disk. Reads it in chunks via a readable stream
 * instead of `readFileSync` — `data.db` and portal uploads can run into the
 * hundreds of megabytes, and slurping each one whole into a Buffer before
 * hashing it is the same memory-spike antipattern that was fixed for
 * `gzipSync` earlier in this subsystem (Important finding, task 1 review).
 */
async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

/** Recursively list every regular file under `dir`, relative to `dir`, using
 *  POSIX-style separators and sorted paths. Symlinks are skipped — same
 *  policy as the copy step in platform-snapshot.ts: staging is meant to hold
 *  real bytes, and a manifest entry with no corresponding real content would
 *  make `verifyManifest` either fail on something the copy step never
 *  claimed to produce, or silently skip verifying it. `manifest.json` itself
 *  is excluded since it is not part of the payload it describes. */
function listStagedFiles(rootDir: string): string[] {
  const out: string[] = [];
  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relative(rootDir, abs).split('\\').join('/');
      if (rel === MANIFEST_FILENAME) continue;
      out.push(rel);
    }
  }
  walk(rootDir);
  out.sort();
  return out;
}

/** A `*.db` staged file is inventoried in `manifest.db`, everything else in
 *  `manifest.files`. Sidecars (`-wal`/`-shm`) are not expected in staging —
 *  both snapshot mechanisms (`Database#backup()` and `VACUUM INTO`) produce a
 *  single checkpointed file — so no special-casing for them is needed here. */
function isDbPath(relPath: string): boolean {
  return relPath.endsWith('.db');
}

/**
 * Самая свежая отметка времени в строках базы (§6.7), в ISO — или `null`.
 *
 * Ищется по КОНВЕНЦИИ схемы, а не по списку таблиц: каждая таблица этой
 * платформы, у которой есть что датировать, несёт `created_at`/`updated_at`
 * (см. packages/db/src/schema/*). Перечислять таблицы поимённо здесь значило
 * бы завести седьмой список, который разъедется со схемой на первой же новой
 * таблице; конвенция разъехаться не может — новая таблица либо соблюдает её,
 * либо ей нечего сообщить о свежести.
 *
 * Форматы времени в этой базе ДВА и они не сравнимы лексикографически:
 * пайплайн пишет ISO (`2026-09-03T10:00:00.000Z`), а `DEFAULT (datetime('now'))`
 * — SQLite'овский `2026-09-03 10:00:00`. Голый `MAX()` по смеси выбрал бы ISO
 * всегда, потому что `'T'` (0x54) больше пробела (0x20) — то есть «самой
 * свежей» оказывалась бы просто строка другого формата. Поэтому каждое
 * значение приводится к эпохе и сравнивается числом.
 *
 * Никогда не бросает: свежесть — сведение О снимке, а не условие его снятия.
 * База без единой датированной строки — законное состояние (свежая установка).
 */
function latestRowTimestamp(db: Database.Database): string | null {
  let bestMs: number | null = null;
  let best: string | null = null;
  try {
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
      .all() as { name: string }[];
    for (const { name } of tables) {
      const cols = (db.pragma(`table_info(${JSON.stringify(name)})`) as { name: string }[]).map(
        (c) => c.name,
      );
      for (const col of ['updated_at', 'created_at']) {
        if (!cols.includes(col)) continue;
        const row = db
          .prepare(`SELECT MAX(${JSON.stringify(col)}) AS v FROM ${JSON.stringify(name)}`)
          .get() as { v: string | null } | undefined;
        const raw = row?.v;
        if (typeof raw !== 'string' || raw === '') continue;
        // `datetime('now')` пишет UTC без зоны — без 'Z' Date прочитал бы его
        // как местное время и сдвинул на часовой пояс хоста.
        const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
          ? `${raw.replace(' ', 'T')}Z`
          : raw;
        const ms = Date.parse(normalized);
        if (Number.isNaN(ms)) continue;
        if (bestMs === null || ms > bestMs) {
          bestMs = ms;
          best = new Date(ms).toISOString();
        }
      }
    }
  } catch {
    return null;
  }
  return best;
}

/**
 * Open a staged `*.db` file read-only and read the integrity facts the
 * manifest publishes for it: the same `quick_check`/`page_count` pair
 * `validateSqliteFile` runs (re-run here because that function only returns
 * pass/fail, not the numbers), plus `user_version` and the migrations head.
 *
 * Throws on any failure — a `.db` entry in the manifest is a claim that this
 * file is a valid, migrated database, and that claim must come from actually
 * checking it, not from copying a constant.
 */
function inspectSqliteFile(path: string): {
  quickCheck: 'ok';
  pageCount: number;
  userVersion: number;
  migrationsHead: string | null;
  latestRowTs: string | null;
} {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const quickCheck = db.pragma('quick_check', { simple: true });
    if (quickCheck !== 'ok') {
      throw new Error(`snapshot-manifest: quick_check failed for ${path}: ${String(quickCheck)}`);
    }
    const pageCount = db.pragma('page_count', { simple: true });
    if (typeof pageCount !== 'number' || pageCount <= 0) {
      throw new Error(`snapshot-manifest: page_count invalid for ${path}: ${String(pageCount)}`);
    }
    const userVersion = db.pragma('user_version', { simple: true });

    // drizzle-orm's better-sqlite3 migrator creates `__drizzle_migrations`
    // (id, hash, created_at) and reads it with exactly this ORDER BY —
    // matched here so "the head" means the same row the migrator itself
    // would treat as the latest applied migration.
    let migrationsHead: string | null = null;
    const hasTable = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'`)
      .get();
    if (hasTable) {
      const row = db
        .prepare('SELECT hash FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1')
        .get() as { hash: string } | undefined;
      migrationsHead = row?.hash ?? null;
    }

    return {
      quickCheck: 'ok',
      pageCount,
      userVersion: Number(userVersion),
      migrationsHead,
      latestRowTs: latestRowTimestamp(db),
    };
  } finally {
    db.close();
  }
}

/**
 * Build the snapshot manifest for everything already staged under
 * `stagingDir`, write it to `<stagingDir>/manifest.json`, and return it.
 *
 * Must run AFTER all files are copied into staging — it hashes and inspects
 * what it finds on disk, it does not know what `snapshotPlatform` intended to
 * put there. Async because both the file-hashing (streamed sha256) and the
 * `.db` inventory need to await that streaming.
 */
export async function buildManifest(
  stagingDir: string,
  meta: BuildManifestMeta,
): Promise<SnapshotManifest> {
  const relPaths = listStagedFiles(stagingDir);
  const dbPaths = relPaths.filter(isDbPath);
  const filePaths = relPaths.filter((p) => !isDbPath(p));

  const db: SnapshotManifestDb[] = [];
  for (const relPath of dbPaths) {
    const abs = join(stagingDir, relPath);
    const bytes = statSync(abs).size;
    const sha256 = await sha256File(abs);
    const { quickCheck, pageCount, userVersion, migrationsHead, latestRowTs } =
      inspectSqliteFile(abs);
    db.push({
      path: relPath,
      bytes,
      sha256,
      quick_check: quickCheck,
      page_count: pageCount,
      user_version: userVersion,
      migrations_head: migrationsHead,
      latest_row_ts: latestRowTs,
    });
  }

  const files: SnapshotManifestFile[] = [];
  for (const relPath of filePaths) {
    const abs = join(stagingDir, relPath);
    const bytes = statSync(abs).size;
    const sha256 = await sha256File(abs);
    files.push({ path: relPath, bytes, sha256 });
  }

  // Максимум по всем базам снимка: одна пустая база не должна занижать
  // свежесть всего снимка, а одна живая — доказывает её за весь.
  const latestRowTs =
    db
      .map((e) => e.latest_row_ts)
      .filter((v): v is string => v !== null)
      .sort()
      .pop() ?? null;

  const withoutHash: Omit<SnapshotManifest, 'manifest_sha256'> = {
    manifest_version: 2,
    producer: {
      product: 'frostdeploy',
      version: producerVersion(),
      git_sha: process.env.FD_GIT_SHA || null,
    },
    snapshot_at: meta.snapshotAt,
    scope: 'platform',
    consistency: {
      order: 'db-then-files',
      skew_seconds: meta.skewSeconds,
      latest_row_ts: latestRowTs,
    },
    db,
    files,
  };

  const manifest_sha256 = sha256Hex(JSON.stringify(canonicalize(withoutHash)));
  const manifest: SnapshotManifest = { ...withoutHash, manifest_sha256 };

  writeFileSync(join(stagingDir, MANIFEST_FILENAME), JSON.stringify(manifest, null, 2));
  return manifest;
}

/**
 * Offline verification of a staged snapshot, by comparing `manifest.json`
 * against what is actually sitting in `stagingDir` — no trust in anything
 * the manifest merely claims about itself.
 *
 * Three checks, in order (self-hash first: no point cross-checking files
 * against a manifest that has already been tampered with):
 *
 *  1. `manifest_sha256` recomputed over the manifest's own recorded content
 *     (minus that field) must match the stored value — catches a hand-edited
 *     or corrupted `manifest.json`.
 *  2. Every entry the manifest lists (`db` and `files` both) must exist on
 *     disk, with matching byte size and a matching streamed sha256 — catches
 *     substitution and truncation. This is checked in the
 *     manifest-says-it-exists direction only: an extra file present in
 *     staging that the manifest never mentions is an orphan, not an error
 *     (per the plan — a snapshot can pick up a straggler and still be
 *     trusted for everything it did enumerate).
 */
export async function verifyManifest(stagingDir: string): Promise<VerifyManifestResult> {
  const manifestPath = join(stagingDir, MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    return { ok: false, reason: 'manifest.json is missing from staging' };
  }

  let manifest: SnapshotManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as SnapshotManifest;
  } catch (err) {
    return {
      ok: false,
      reason: `manifest.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const { manifest_sha256, ...rest } = manifest;
  const recomputed = sha256Hex(JSON.stringify(canonicalize(rest)));
  if (recomputed !== manifest_sha256) {
    return {
      ok: false,
      reason: 'manifest_sha256 mismatch: manifest.json content does not match its own self-hash',
    };
  }

  const entries: Array<{ path: string; bytes: number; sha256: string }> = [
    ...(manifest.db ?? []),
    ...(manifest.files ?? []),
  ];

  for (const entry of entries) {
    const abs = join(stagingDir, entry.path);
    if (!existsSync(abs)) {
      return { ok: false, reason: `manifest entry missing on disk: ${entry.path}` };
    }
    const bytes = statSync(abs).size;
    if (bytes !== entry.bytes) {
      return {
        ok: false,
        reason: `size mismatch for ${entry.path}: manifest says ${entry.bytes} bytes, disk has ${bytes}`,
      };
    }
    const sha256 = await sha256File(abs);
    if (sha256 !== entry.sha256) {
      return {
        ok: false,
        reason: `sha256 mismatch for ${entry.path}: file was modified or truncated since the snapshot`,
      };
    }
  }

  return { ok: true };
}
