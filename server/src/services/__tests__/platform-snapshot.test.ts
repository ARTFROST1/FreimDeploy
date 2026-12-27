import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  symlinkSync,
  chmodSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import Database from 'better-sqlite3';

const state = vi.hoisted(() => ({ forceInvalid: false }));

// Lets one test force validateSqliteFile to fail without touching every other
// test in this file — same pattern as s3-backup-service.test.ts's `state`.
vi.mock('@fd/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fd/db')>();
  return {
    ...actual,
    validateSqliteFile: (p: string) =>
      state.forceInvalid
        ? { ok: false, reason: 'forced-invalid-for-test' }
        : actual.validateSqliteFile(p),
  };
});

import { validateSqliteFile } from '@fd/db';
import { snapshotSqlite, snapshotPlatform, PortalPairError } from '../platform-snapshot.js';

let root: string;

beforeEach(() => {
  state.forceInvalid = false;
  root = mkdtempSync(join(tmpdir(), 'fd-platform-snapshot-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function makeWalDb(path: string): void {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE t (v TEXT)');
  db.prepare('INSERT INTO t (v) VALUES (?)').run('seed');
  db.close();
}

/** A CommonJS child script (forced via --input-type=commonjs so it does not
 *  inherit the workspace's "type": "module") that opens the given WAL
 *  database and commits INSERTs in a tight loop until killed — the
 *  "another process is actively writing" topology from spec §9.1.
 *
 *  Prints a sentinel line to stdout right after its FIRST successful INSERT,
 *  so the test can wait for "the writer is actually inside its loop" instead
 *  of guessing with a fixed sleep — a cold CI runner can take far longer than
 *  a warm dev machine to spin up a child process and get past its first
 *  SQLITE_BUSY retry, and a fixed `setTimeout` that fires too early silently
 *  degrades this test into "VACUUM INTO on an idle database", which proves
 *  nothing about the foreign-writer case it exists to cover. */
const BUSY_WRITER_SCRIPT = `
const Database = require('better-sqlite3');
const db = new Database(process.argv[1]);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');
const stmt = db.prepare('INSERT INTO t (v) VALUES (?)');
let announced = false;
while (true) {
  try {
    stmt.run('x'.repeat(200));
    if (!announced) {
      announced = true;
      console.log('WRITER_READY');
    }
  } catch (e) { /* keep looping through SQLITE_BUSY */ }
}
`;

const WRITER_READY_SENTINEL = 'WRITER_READY';

/** Wait for `sentinel` to appear on the child's stdout, or reject if it exits
 *  first. Listeners are always cleaned up so a later `child.kill()` (the
 *  caller's `finally`) cannot trigger a stray rejection after this already
 *  settled. */
function waitForStdoutLine(child: ChildProcess, sentinel: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let buf = '';
    const onData = (chunk: Buffer) => {
      buf += chunk.toString();
      if (buf.includes(sentinel)) {
        cleanup();
        resolve();
      }
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`writer process exited (code ${code}) before announcing readiness`));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    function cleanup(): void {
      child.stdout?.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
    }
    child.stdout?.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

describe('snapshotSqlite', () => {
  it('with a handle, uses the Online Backup API (same-process exception)', async () => {
    const dbPath = join(root, 'data.db');
    const dest = join(root, 'out.db');
    const src = new Database(dbPath);
    src.pragma('journal_mode = WAL');
    src.exec('CREATE TABLE t (v TEXT)');
    src.prepare('INSERT INTO t (v) VALUES (?)').run('hello');

    await snapshotSqlite(dbPath, dest, src);
    src.close();

    expect(existsSync(dest)).toBe(true);
    expect(validateSqliteFile(dest)).toEqual({ ok: true });
  });

  it('without a handle, snapshots a WAL database under an active external writer via VACUUM INTO', async () => {
    // This is the regression test for the stage-0 measurement (spec §9.1):
    // `.backup()`/`.backup` against a foreign writer never converges
    // (killed at 90s, 0 bytes); VACUUM INTO finishes in under a second.
    const dbPath = join(root, 'data.db');
    makeWalDb(dbPath);

    const child = spawn('node', ['--input-type=commonjs', '-e', BUSY_WRITER_SCRIPT, dbPath], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    try {
      // Handshake: wait for the writer's own confirmation that it has
      // committed at least once, instead of guessing with a fixed sleep.
      await waitForStdoutLine(child, WRITER_READY_SENTINEL);

      const dest = join(root, 'out.db');
      await snapshotSqlite(dbPath, dest);

      expect(existsSync(dest)).toBe(true);
      expect(validateSqliteFile(dest)).toEqual({ ok: true });
    } finally {
      child.kill('SIGKILL');
    }
  }, 15000);

  it('refuses when the destination already exists, without touching it', async () => {
    const dbPath = join(root, 'data.db');
    makeWalDb(dbPath);
    const dest = join(root, 'out.db');
    writeFileSync(dest, 'already here');

    await expect(snapshotSqlite(dbPath, dest)).rejects.toThrow(/already exists/);
    expect(readFileSync(dest, 'utf8')).toBe('already here');
  });

  it('deletes the target and throws when the snapshot fails the triple validation', async () => {
    const dbPath = join(root, 'data.db');
    makeWalDb(dbPath);
    const dest = join(root, 'out.db');

    state.forceInvalid = true;
    await expect(snapshotSqlite(dbPath, dest)).rejects.toThrow(/forced-invalid-for-test/);
    expect(existsSync(dest)).toBe(false);
  });
});

describe('snapshotPlatform', () => {
  it('refuses when the staging directory is not empty, before doing anything', async () => {
    const staging = join(root, 'staging');
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, 'stray.txt'), 'x');

    const dbPath = join(root, 'data.db');
    makeWalDb(dbPath);

    await expect(
      snapshotPlatform(
        { dbPath, envPath: null, portalDir: null, mtlsDir: null, sqlite: null },
        staging,
      ),
    ).rejects.toThrow(/not empty/);

    // Untouched: the precondition check runs before any copy or mkdir.
    expect(readdirSync(staging)).toEqual(['stray.txt']);
  });

  it('refuses a portal.db with no paired portal.env, and cleans up staging', async () => {
    const dbPath = join(root, 'data.db');
    makeWalDb(dbPath);

    const portalDir = join(root, 'portal-src');
    mkdirSync(portalDir, { recursive: true });
    makeWalDb(join(portalDir, 'portal.db'));
    // Deliberately no portal.env: the portal encryption key would be missing.

    const staging = join(root, 'staging');
    await expect(
      snapshotPlatform({ dbPath, envPath: null, portalDir, mtlsDir: null, sqlite: null }, staging),
    ).rejects.toThrow(PortalPairError);

    expect(existsSync(staging) ? readdirSync(staging) : []).toEqual([]);
  });

  it('copies a lone portal.env with no portal.db — that pairing is not an error', async () => {
    const dbPath = join(root, 'data.db');
    makeWalDb(dbPath);

    const portalDir = join(root, 'portal-src');
    mkdirSync(portalDir, { recursive: true });
    writeFileSync(join(portalDir, 'portal.env'), 'PORTAL_ENCRYPTION_KEY=xyz');

    const staging = join(root, 'staging');
    const result = await snapshotPlatform(
      { dbPath, envPath: null, portalDir, mtlsDir: null, sqlite: null },
      staging,
    );

    expect(existsSync(join(staging, 'portal', 'portal.env'))).toBe(true);
    expect(existsSync(join(staging, 'portal', 'portal.db'))).toBe(false);
    expect(result.files).not.toContain('portal/portal.db');
  });

  it('does not follow symlinks when copying the mtls directory', async () => {
    const dbPath = join(root, 'data.db');
    makeWalDb(dbPath);

    const mtlsDir = join(root, 'mtls-src');
    mkdirSync(mtlsDir, { recursive: true });
    writeFileSync(join(mtlsDir, 'ca.crt'), 'real cert bytes');

    const secretOutside = join(root, 'secret-outside.key');
    writeFileSync(secretOutside, 'CA private key that must never leave via a followed symlink');
    symlinkSync(secretOutside, join(mtlsDir, 'ca.key'));

    const staging = join(root, 'staging');
    const result = await snapshotPlatform(
      { dbPath, envPath: null, portalDir: null, mtlsDir, sqlite: null },
      staging,
    );

    expect(existsSync(join(staging, 'mtls', 'ca.crt'))).toBe(true);
    // The symlink itself is skipped — its target's content is not copied
    // under any name inside staging.
    expect(existsSync(join(staging, 'mtls', 'ca.key'))).toBe(false);
    expect(readdirSync(join(staging, 'mtls'))).toEqual(['ca.crt']);
    expect(result.files).not.toContain('mtls/ca.key');
  });

  it('snapshots data.db via the Online Backup API when a handle is supplied', async () => {
    const dbPath = join(root, 'data.db');
    const src = new Database(dbPath);
    src.pragma('journal_mode = WAL');
    src.exec('CREATE TABLE t (v TEXT)');
    src.prepare('INSERT INTO t (v) VALUES (?)').run('panel-row');

    const staging = join(root, 'staging');
    const result = await snapshotPlatform(
      { dbPath, envPath: null, portalDir: null, mtlsDir: null, sqlite: src },
      staging,
    );
    src.close();

    expect(existsSync(join(staging, 'data.db'))).toBe(true);
    expect(validateSqliteFile(join(staging, 'data.db'))).toEqual({ ok: true });
    expect(result.files).toContain('data.db');
    expect(existsSync(result.manifestPath)).toBe(true);
  });

  it('assembles the full platform snapshot: both DBs, both env files, mtls, uploads, and a manifest', async () => {
    const dbPath = join(root, 'data.db');
    makeWalDb(dbPath);

    const envPath = join(root, 'panel.env');
    writeFileSync(envPath, 'ENCRYPTION_KEY=abc');

    const portalDir = join(root, 'portal-src');
    mkdirSync(portalDir, { recursive: true });
    makeWalDb(join(portalDir, 'portal.db'));
    writeFileSync(join(portalDir, 'portal.env'), 'PORTAL_ENCRYPTION_KEY=xyz');
    mkdirSync(join(portalDir, 'uploads'), { recursive: true });
    writeFileSync(join(portalDir, 'uploads', 'pic.jpg'), 'binary-ish');

    const mtlsDir = join(root, 'mtls-src');
    mkdirSync(mtlsDir, { recursive: true });
    writeFileSync(join(mtlsDir, 'ca.crt'), 'cert');

    const staging = join(root, 'staging');
    const result = await snapshotPlatform(
      { dbPath, envPath, portalDir, mtlsDir, sqlite: null },
      staging,
    );

    expect(existsSync(join(staging, 'data.db'))).toBe(true);
    expect(existsSync(join(staging, 'portal', 'portal.db'))).toBe(true);
    expect(readFileSync(join(staging, 'env', 'panel.env'), 'utf8')).toBe('ENCRYPTION_KEY=abc');
    expect(readFileSync(join(staging, 'portal', 'portal.env'), 'utf8')).toBe(
      'PORTAL_ENCRYPTION_KEY=xyz',
    );
    expect(readFileSync(join(staging, 'mtls', 'ca.crt'), 'utf8')).toBe('cert');
    expect(readFileSync(join(staging, 'portal', 'uploads', 'pic.jpg'), 'utf8')).toBe('binary-ish');

    const manifest = JSON.parse(readFileSync(result.manifestPath, 'utf8')) as {
      db: { path: string; quick_check: string; page_count: number }[];
      files: { path: string }[];
      consistency: { order: string; skew_seconds: number };
    };
    // .db files are inventoried in `db` (with integrity facts), not `files`.
    const dbPaths = manifest.db.map((f) => f.path).sort();
    expect(dbPaths).toEqual(['data.db', 'portal/portal.db'].sort());
    for (const entry of manifest.db) {
      expect(entry.quick_check).toBe('ok');
      expect(entry.page_count).toBeGreaterThan(0);
    }

    const filePaths = manifest.files.map((f) => f.path).sort();
    expect(filePaths).toEqual(
      ['env/panel.env', 'mtls/ca.crt', 'portal/portal.env', 'portal/uploads/pic.jpg'].sort(),
    );
    expect(manifest.consistency.order).toBe('db-then-files');
    expect(manifest.consistency.skew_seconds).toBeGreaterThanOrEqual(0);
  });

  it('validates every snapshotted database (data.db and portal.db) with the triple check', async () => {
    const dbPath = join(root, 'data.db');
    makeWalDb(dbPath);
    const portalDir = join(root, 'portal-src');
    mkdirSync(portalDir, { recursive: true });
    makeWalDb(join(portalDir, 'portal.db'));
    writeFileSync(join(portalDir, 'portal.env'), 'PORTAL_ENCRYPTION_KEY=xyz');

    const staging = join(root, 'staging');
    await snapshotPlatform(
      { dbPath, envPath: null, portalDir, mtlsDir: null, sqlite: null },
      staging,
    );

    expect(validateSqliteFile(join(staging, 'data.db'))).toEqual({ ok: true });
    expect(validateSqliteFile(join(staging, 'portal', 'portal.db'))).toEqual({ ok: true });
  });
});

/**
 * §6.17: снимок ПЛАТФОРМЫ падал целиком в окне «панель остановлена, `-shm`
 * нет, каталог базы не пишется тому, кто снимает». Это ровно положение
 * бэкап-агента: `CAP_DAC_READ_SEARCH` даёт ЧТЕНИЕ, а WAL-базе для read-only
 * соединения нужен разделяемый индекс, который негде создать. Ночной снимок
 * панели не снимался вовсе — до ручного вмешательства. У bash-агента этот
 * случай разобран с рождения (`immutable=1`), у панельного инструмента — нет.
 */
describe('snapshotSqlite — запасной путь, когда read-only открыть нельзя (§6.17)', () => {
  let dir: string;
  let dbPath: string;
  let out: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fd-snapshot-immutable-'));
    mkdirSync(join(dir, 'db'), { recursive: true });
    dbPath = join(dir, 'db', 'data.db');
    out = join(dir, 'out.db');
    const w = new Database(dbPath);
    w.pragma('journal_mode = WAL');
    w.exec('CREATE TABLE t (v TEXT)');
    w.prepare('INSERT INTO t (v) VALUES (?)').run('committed');
    w.pragma('wal_checkpoint(TRUNCATE)');
    w.close();
  });

  afterEach(() => {
    try {
      chmodSync(join(dir, 'db'), 0o755);
    } catch {
      /* уже вернули */
    }
    rmSync(dir, { recursive: true, force: true });
  });

  /** Каталог базы только на чтение — `-shm` создать негде. */
  const sealDir = () => chmodSync(join(dir, 'db'), 0o555);

  it('снимает базу при пустом -wal вместо того, чтобы упасть', async () => {
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    sealDir();

    await snapshotSqlite(dbPath, out);

    expect(existsSync(out)).toBe(true);
    const read = new Database(out, { readonly: true });
    expect(read.prepare('SELECT v FROM t').get()).toEqual({ v: 'committed' });
    read.close();
  });

  it('ОТКАЗЫВАЕТ при непустом -wal — молчаливый откат данных хуже отказа', async () => {
    // Зафиксированная транзакция, оставшаяся в -wal: панель умерла нечисто.
    // close() чекпойнтит сам, поэтому непустой -wal воспроизводим явно: нас
    // интересует РЕШЕНИЕ по его размеру, а не способ его получить.
    writeFileSync(`${dbPath}-wal`, Buffer.alloc(4096, 1));
    rmSync(`${dbPath}-shm`, { force: true });
    sealDir();

    await expect(snapshotSqlite(dbPath, out)).rejects.toThrow(/-wal holds \d+ bytes/);
    expect(existsSync(out)).toBe(false);
  });

  it('обычный путь не задет: с доступным каталогом идёт VACUUM INTO', async () => {
    await snapshotSqlite(dbPath, out);
    expect(existsSync(out)).toBe(true);
  });
});
