import {
  existsSync,
  mkdirSync,
  readdirSync,
  copyFileSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import Database, { type Database as SqliteDatabase } from 'better-sqlite3';
import { validateSqliteFile } from '@fd/db';
import { buildManifest } from './snapshot-manifest.js';

/**
 * Sources for a platform-layer snapshot. All paths are read-only inputs —
 * this library never writes outside `stagingDir` (Global Constraints in the
 * plan: "снимок не имеет права трогать исходные файлы").
 */
export interface SnapshotSource {
  /** data.db */
  dbPath: string;
  /** /opt/frostdeploy/.env */
  envPath: string | null;
  /** /var/lib/frostdeploy-portal (portal.db, portal.env, uploads/) */
  portalDir: string | null;
  /**
   * Каталог загрузок портала, когда он НЕ `<portalDir>/uploads` (§6.17).
   *
   * У портала это настраиваемая величина (`PORTAL_UPLOADS_DIR` в его
   * `portal.env`), а снимок выводил её из `portalDir` жёстко: хост, у которого
   * загрузки вынесены на отдельный том, терял их из бэкапа МОЛЧА — тот же
   * класс, что BKP-F11. `undefined` — «не сказали, считай по-старому»;
   * `null` — «загрузок нет, пропусти».
   */
  uploadsDir?: string | null;
  /** /etc/frostdeploy/mtls */
  mtlsDir: string | null;
  /** Open handle when running inside the panel; null in the CLI (panel stopped). */
  sqlite: SqliteDatabase | null;
}

export interface SnapshotResult {
  manifestPath: string;
  /** Staging-relative paths of every file copied, INCLUDING manifest.json. */
  files: string[];
}

/**
 * `portal.db` was found but `portal.env` was not. Thrown instead of silently
 * shipping a keyless database: `PORTAL_ENCRYPTION_KEY` lives only in
 * `portal.env`, and `ensurePortalEnv` (cms-service.ts) would happily mint a
 * NEW key for a restored database with none — turning every ciphertext in it
 * into permanently unreadable garbage, with no error at restore time to say
 * so. Failing the snapshot now is much cheaper than that surprise later.
 */
export class PortalPairError extends Error {
  constructor() {
    super(
      'portal.db exists without its paired portal.env: the portal encryption ' +
        'key (PORTAL_ENCRYPTION_KEY) lives only in portal.env, so a snapshot ' +
        'without it would restore to a database of undecryptable ciphertext.',
    );
    this.name = 'PortalPairError';
  }
}

/**
 * Отказ read-only открытия, у которого причина — НЕДОСТУПНЫЙ `-shm` (§6.17).
 *
 * WAL-база требует разделяемого индекса `<db>-shm`; read-only соединение, у
 * которого его нет и создать его негде (каталог базы не пишется — ровно
 * случай бэкап-агента: `CAP_DAC_READ_SEARCH` даёт ЧТЕНИЕ, не запись), ложится
 * до единого прочитанного байта. Какое из двух сообщений выйдет —
 * платформозависимо: macOS отдаёт CANTOPEN «unable to open database file»,
 * Linux — SQLITE_READONLY_CANTINIT «attempt to write a readonly database».
 * Физическая ситуация одна, поэтому и обрабатываются они вместе — тот же
 * разбор, что у bash-агента (scripts/fd-backup, snapshot_db).
 */
function isShmInitFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes('unable to open database file') ||
    msg.includes('attempt to write a readonly database')
  );
}

/**
 * Запасной путь снимка, когда read-only соединение невозможно (§6.17).
 *
 * До этой ветки снимок ПЛАТФОРМЫ падал целиком: окно «панель остановлена или
 * умерла, `-shm` нет, каталог базы агенту не пишется» означало, что ночной
 * снимок панели не снимается вовсе — до ручного вмешательства. У bash-агента
 * этот случай разобран с самого начала (`immutable=1`), у панельного
 * инструмента — не был.
 *
 * Правило зеркалирует агента ДОСЛОВНО, включая единственную настоящую
 * страховку: запасной путь применим, ТОЛЬКО когда `-wal` отсутствует или пуст.
 * Непустой `-wal` — это зафиксированные транзакции, которых в главном файле
 * ещё нет; снимок без них — молчаливый откат данных, а он хуже отсутствия
 * снимка (отсутствие видно, откат — нет).
 *
 * Механизм отличается от агентского, и это вынужденно: `immutable=1`
 * передаётся SQLite через URI-имя файла, а better-sqlite3 URI не принимает —
 * он проверяет путь сам и отвергает `file:...?immutable=1` ещё до SQLite.
 * Поэтому здесь побайтовая копия главного файла с последующей ПОЛНОЙ
 * валидацией (`validateSqliteFile` — заголовок, `quick_check`, `page_count`).
 * Предпосылка ровно та же, что делает законным `immutable=1`: пустой `-wal`
 * означает, что главный файл и есть последнее зафиксированное состояние.
 */
function immutableFallback(srcPath: string, destPath: string): void {
  const wal = `${srcPath}-wal`;
  const walSize = existsSync(wal) ? statSync(wal).size : 0;
  if (walSize > 0) {
    throw new Error(
      `snapshotSqlite: ${srcPath} cannot be opened read-only (no usable -shm) and its ` +
        `-wal holds ${walSize} bytes of committed data — a snapshot of the main file alone ` +
        'would silently roll those transactions back. Start the panel (or run this tool as a ' +
        'user that can write next to the database) so the WAL can be checkpointed first.',
    );
  }
  console.warn(
    `[platform-snapshot] ${srcPath}: read-only open failed (no usable -shm); ` +
      'falling back to a byte copy — legal here only because -wal is empty',
  );
  copyFileSync(srcPath, destPath);
}

/**
 * Snapshot one SQLite database to `destPath`, then run the triple validation
 * (`validateSqliteFile`) and delete the target on failure.
 *
 * Two mechanisms, chosen by whether `handle` is supplied — see spec §9.1:
 *
 * - WITH a handle (same process, same connection as the writer — the panel's
 *   own `data.db`): the Online Backup API. This is the one documented
 *   exception to "a foreign writer restarts the backup process and it never
 *   converges" — because there IS no foreign writer, just this handle.
 * - WITHOUT a handle (CLI, or the panel is stopped): a fresh read-only
 *   connection plus `VACUUM INTO`, which runs inside a single reading
 *   transaction and is therefore correct even under an actively-writing
 *   foreign process (measured: ~1s / 260MB vs. `.backup`'s 90s timeout / 0
 *   bytes). `busy_timeout` is set in case the writer briefly holds the
 *   RESERVED lock `VACUUM INTO`'s snapshot-starting read needs to wait past.
 *
 * `destPath` must not already exist — VACUUM INTO refuses to overwrite, and
 * requiring it up front for BOTH paths keeps the contract uniform. Callers
 * (snapshotPlatform) pass fixed, staging-relative names into an
 * already-verified-empty directory, so this is only ever a caller bug.
 */
export async function snapshotSqlite(
  srcPath: string,
  destPath: string,
  handle?: SqliteDatabase,
): Promise<void> {
  if (existsSync(destPath)) {
    throw new Error(`snapshotSqlite: destination already exists: ${destPath}`);
  }

  try {
    if (handle) {
      // In-process Online Backup API: steps internally, does not block the
      // event loop. better-sqlite3's `.backup()` is Promise-returning — the
      // plan's sketch of this function as fully synchronous does not survive
      // that API, so this function is async throughout (see task report).
      await handle.backup(destPath);
    } else {
      try {
        const src = new Database(srcPath, { readonly: true, fileMustExist: true });
        try {
          src.pragma('busy_timeout = 5000');
          src.prepare('VACUUM INTO ?').run(destPath);
        } finally {
          src.close();
        }
      } catch (err) {
        if (!isShmInitFailure(err)) throw err;
        immutableFallback(srcPath, destPath);
      }
    }

    const verdict = validateSqliteFile(destPath);
    if (!verdict.ok) {
      throw new Error(
        `snapshotSqlite: snapshot of ${srcPath} failed validation: ${verdict.reason}`,
      );
    }
  } catch (err) {
    if (existsSync(destPath)) unlinkSync(destPath);
    throw err;
  }
}

/**
 * Recursively copy a directory tree, skipping symlinks entirely — neither
 * their target's content nor an entry for them lands in `destDir`.
 *
 * Decision (documented per the plan's "реши и задокументируй"): symlinks are
 * dropped SILENTLY from the copy and from the returned file list, not
 * recorded as a placeholder. A recorded-but-empty manifest entry would claim
 * a file exists in the snapshot that a restore cannot find, which is worse
 * than the entry simply not existing. The caller (snapshotPlatform) still
 * gets visibility: it logs a warning per skipped link so an operator watching
 * the job output is not blindsided, without polluting the manifest with
 * entries that have no corresponding bytes.
 *
 * Returns the list of copied files as `destDir`-relative POSIX paths.
 */
function copyTreeNoSymlinks(srcDir: string, destDir: string): string[] {
  const copied: string[] = [];
  function walk(src: string, dest: string): void {
    mkdirSync(dest, { recursive: true });
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      const srcPath = join(src, entry.name);
      const destPath = join(dest, entry.name);
      if (entry.isSymbolicLink()) {
        console.warn(`[platform-snapshot] skipping symlink, not followed: ${srcPath}`);
        continue;
      }
      if (entry.isDirectory()) {
        walk(srcPath, destPath);
        continue;
      }
      if (!entry.isFile()) continue; // sockets, devices, fifos: nothing to copy
      copyFileSync(srcPath, destPath);
      copied.push(relative(destDir, destPath).split('\\').join('/'));
    }
  }
  walk(srcDir, destDir);
  copied.sort();
  return copied;
}

/**
 * Build a consistent snapshot of the platform layer (data.db, portal.db,
 * both env files, mtls, portal uploads) into `stagingDir`, plus a manifest.
 *
 * Order matters (spec §9.3): BOTH databases first (T0), then plain files
 * (T1). If a file referenced by a T0 row is deleted before T1, it is simply
 * missing from the file snapshot too — a broken reference, same as it would
 * be moments after a live restore. The other order is worse: a T1 database
 * row can reference a file the T0 file-snapshot never saw, which is a lie
 * the manifest cannot detect. `skew_seconds` (T1 - T0) goes into the
 * manifest for monitoring.
 */
export async function snapshotPlatform(
  src: SnapshotSource,
  stagingDir: string,
): Promise<SnapshotResult> {
  mkdirSync(stagingDir, { recursive: true });
  if (readdirSync(stagingDir).length > 0) {
    throw new Error(`snapshotPlatform: staging directory is not empty: ${stagingDir}`);
  }

  const files: string[] = [];
  try {
    // --- T0: databases ---------------------------------------------------
    const t0 = Date.now();

    await snapshotSqlite(src.dbPath, join(stagingDir, 'data.db'), src.sqlite ?? undefined);
    files.push('data.db');

    const portalDbPath = src.portalDir ? join(src.portalDir, 'portal.db') : null;
    const portalEnvPath = src.portalDir ? join(src.portalDir, 'portal.env') : null;
    const hasPortalDb = portalDbPath !== null && existsSync(portalDbPath);
    const hasPortalEnv = portalEnvPath !== null && existsSync(portalEnvPath);

    if (hasPortalDb && !hasPortalEnv) {
      throw new PortalPairError();
    }

    if (hasPortalDb && portalDbPath) {
      mkdirSync(join(stagingDir, 'portal'), { recursive: true });
      await snapshotSqlite(portalDbPath, join(stagingDir, 'portal', 'portal.db'));
      files.push('portal/portal.db');
    }

    // --- T1: plain files ---------------------------------------------------
    if (src.envPath && existsSync(src.envPath)) {
      mkdirSync(join(stagingDir, 'env'), { recursive: true });
      copyFileSync(src.envPath, join(stagingDir, 'env', 'panel.env'));
      files.push('env/panel.env');
    }

    if (hasPortalEnv && portalEnvPath) {
      mkdirSync(join(stagingDir, 'portal'), { recursive: true });
      copyFileSync(portalEnvPath, join(stagingDir, 'portal', 'portal.env'));
      files.push('portal/portal.env');
    }

    if (src.mtlsDir && existsSync(src.mtlsDir)) {
      const dest = join(stagingDir, 'mtls');
      for (const rel of copyTreeNoSymlinks(src.mtlsDir, dest)) {
        files.push(`mtls/${rel}`);
      }
    }

    if (src.portalDir) {
      const uploadsDir =
        src.uploadsDir === undefined ? join(src.portalDir, 'uploads') : src.uploadsDir;
      if (uploadsDir !== null && existsSync(uploadsDir)) {
        const dest = join(stagingDir, 'portal', 'uploads');
        for (const rel of copyTreeNoSymlinks(uploadsDir, dest)) {
          files.push(`portal/uploads/${rel}`);
        }
      }
    }

    const t1 = Date.now();
    const skewSeconds = (t1 - t0) / 1000;

    await buildManifest(stagingDir, { snapshotAt: new Date(t0).toISOString(), skewSeconds });
    files.push('manifest.json');

    return { manifestPath: join(stagingDir, 'manifest.json'), files };
  } catch (err) {
    // Whatever got copied before the failure is not a usable snapshot —
    // clear staging so a retry starts from the empty-directory precondition
    // this function itself enforces, and so a half-written staging tree is
    // never mistaken for a real one by whatever runs after this (task 3's
    // CLI, restic in stage 3).
    for (const entry of existsSync(stagingDir) ? readdirSync(stagingDir) : []) {
      rmSync(join(stagingDir, entry), { recursive: true, force: true });
    }
    throw err;
  }
}
