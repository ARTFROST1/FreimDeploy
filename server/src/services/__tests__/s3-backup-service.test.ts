import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, type Server } from 'node:http';

const state = vi.hoisted(() => ({ endpoint: '' }));

vi.mock('../settings-service.js', () => ({
  getSetting: (_db: unknown, k: string) =>
    ({
      backup_s3_endpoint: state.endpoint,
      backup_s3_region: 'ru-central-1',
      backup_s3_bucket: 'fd-backups',
    })[k] ?? null,
  getDecryptedSetting: (_db: unknown, k: string) =>
    ({
      backup_s3_access_key: 'tenant-abc:key-123',
      backup_s3_secret_key: 'SK',
      backup_passphrase: 'pass1234',
    })[k] ?? null,
}));

/** Objects the fake S3 holds, keyed as the storage would record them. */
const stored = new Map<string, Buffer>();
const seen: { method: string; url: string }[] = [];
let server: Server;

/** When set, replaces the listing branch below — lets a test serve paginated
 *  ListObjectsV2 responses instead of the single-page `listXml` default. */
let listOverride: ((p: URLSearchParams) => string) | null = null;

/** Minimal ListObjectsV2 response over the keys we hold. */
function listXml(prefix: string): string {
  const keys = [...stored.keys()].filter((k) => k.startsWith(prefix)).sort();
  return (
    `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>` +
    keys
      .map(
        (k) =>
          `<Contents><Key>${k}</Key><Size>${stored.get(k)!.length}</Size>` +
          `<LastModified>2026-08-14T00:00:00.000Z</LastModified></Contents>`,
      )
      .join('') +
    `</ListBucketResult>`
  );
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '', 'http://x');
    seen.push({ method: req.method ?? '', url: req.url ?? '' });
    // Everything after /<bucket>/ is the object key.
    const key = decodeURIComponent(url.pathname.replace(/^\/fd-backups\/?/, ''));

    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        stored.set(key, Buffer.concat(chunks));
        res.writeHead(200).end();
      });
      return;
    }
    if (req.method === 'DELETE') {
      stored.delete(key);
      res.writeHead(204).end();
      return;
    }
    if (url.searchParams.get('list-type') === '2') {
      const body = listOverride
        ? listOverride(url.searchParams)
        : listXml(url.searchParams.get('prefix') ?? '');
      res.writeHead(200, { 'content-type': 'application/xml' }).end(body);
      return;
    }
    const body = stored.get(key);
    if (!body) {
      res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
      return;
    }
    res.writeHead(200).end(body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  state.endpoint = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  stored.clear();
  seen.length = 0;
  listOverride = null;
});

/**
 * Stand-in for better-sqlite3 that writes a real (tiny) SQLite database — not
 * just a header — because restoreS3Backup's target file must survive a real
 * PRAGMA quick_check once that lands (backups stage 1, task 4).
 */
function fakeSqlite() {
  return {
    pragma: vi.fn(),
    backup: async (p: string) => {
      const { default: Database } = await import('better-sqlite3');
      const db = new Database(p);
      // WAL, like the panel's own database and therefore like every real
      // snapshot `sqlite.backup()` produces. It matters: opening a WAL database
      // (as validateSqliteFile does) creates -wal/-shm beside it, which is the
      // whole reason the restore writer has to clean up after itself. A
      // default-journal fixture would hide that.
      db.pragma('journal_mode = WAL');
      db.exec('CREATE TABLE t (v TEXT)');
      db.prepare('INSERT INTO t (v) VALUES (?)').run('snapshot');
      db.close();
    },
  } as never;
}

describe('createS3Backup / listS3Backups', () => {
  it('stores the object under the prefix the listing asks for', async () => {
    const { createS3Backup, listS3Backups } = await import('../s3-backup-service.js');

    const info = await createS3Backup({} as never, fakeSqlite());

    // The key the caller is told about must be the key in the bucket.
    expect([...stored.keys()]).toEqual([info.key]);
    expect(info.key).toMatch(/^frostdeploy\/fd-backup-[\dT-]+\.db\.enc$/);

    // The write itself must travel under the same prefix the listing filters
    // by — exactly the bug objectUrl() fixed in task 1.
    const put = seen.find((s) => s.method === 'PUT');
    expect(put?.url).toContain('/frostdeploy/');

    // And the panel must be able to see it.
    const listed = await listS3Backups({} as never);
    expect(listed.map((o) => o.key)).toEqual([info.key]);
  });

  it('does not turn a successful upload into a failure when retention pruning breaks', async () => {
    // The object is already in the bucket when pruneS3Backups runs, and task 2
    // gave listRaw two brand-new throw paths. Either of them rejected
    // createS3Backup AFTER a perfectly good upload: the scheduler logs FAILED,
    // POST /api/backups answers 500 "Backup failed", and the operator concludes
    // the backups are broken while the bucket is in fine shape.
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { createS3Backup } = await import('../s3-backup-service.js');

    // Truncated listing with neither a continuation token nor a key to
    // continue from — one of those new throw paths.
    listOverride = () =>
      '<?xml version="1.0"?><ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>';

    const info = await createS3Backup({} as never, fakeSqlite());

    expect([...stored.keys()]).toEqual([info.key]); // the upload really happened
    expect(err).toHaveBeenCalledWith(
      expect.stringContaining('retention prune failed'),
      expect.anything(),
    );
    err.mockRestore();
  });

  it('rotates the bucket down to the 30 most recent objects', async () => {
    // pruneS3Backups is one of the three places task 1 touched, `V2-PLAN` §12.1
    // now claims "retention 30 really rotates", and not one test went near the
    // DELETE path. It matters more since the prune's failures stopped
    // propagating (they are logged now, not thrown), so nothing else would
    // notice retention quietly doing nothing.
    const { createS3Backup } = await import('../s3-backup-service.js');

    const seeded = Array.from(
      { length: 40 },
      (_, i) => `frostdeploy/fd-backup-2026-07-01T00-00-${String(i).padStart(2, '0')}.db.enc`,
    );
    for (const k of seeded) stored.set(k, Buffer.from('old'));

    const info = await createS3Backup({} as never, fakeSqlite());

    // 41 objects existed; the 30 lexicographically-largest keys survive, which
    // for an ISO timestamp means the 30 newest.
    const expected = [...seeded, info.key].sort().slice(-30).sort();
    expect([...stored.keys()].sort()).toEqual(expected);
    expect(stored.has(info.key)).toBe(true); // the one just uploaded is never the victim
    expect(seen.filter((s) => s.method === 'DELETE')).toHaveLength(11);
  });

  it('round-trips: an uploaded backup can be fetched back and staged', async () => {
    const { createS3Backup, restoreS3Backup } = await import('../s3-backup-service.js');
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const info = await createS3Backup({} as never, fakeSqlite());
    const dbPath = join(mkdtempSync(join(tmpdir(), 'fd-s3-')), 'data.db');

    await expect(restoreS3Backup({} as never, dbPath, info.key)).resolves.toBeUndefined();
  });

  // Stage 8, task 2 (spec §11): the offsite blob is FDBK2 and carries the
  // portal core when a paired portal.db+portal.env exists; restore lays the
  // extras out for the operator instead of touching the portal's directory.
  it('FDBK2: carries portal.db+portal.env+panel.env and lays them out on restore', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } =
      await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { default: Database } = await import('better-sqlite3');

    const portalDir = mkdtempSync(join(tmpdir(), 'fd-portal-'));
    const portalDb = new Database(join(portalDir, 'portal.db'));
    portalDb.exec('CREATE TABLE c (v TEXT)');
    portalDb.prepare('INSERT INTO c (v) VALUES (?)').run('client-draft');
    portalDb.close();
    writeFileSync(join(portalDir, 'portal.env'), 'PORTAL_ENCRYPTION_KEY=k\n');
    const envDir = mkdtempSync(join(tmpdir(), 'fd-env-'));
    writeFileSync(join(envDir, '.env'), 'ENCRYPTION_KEY=e\n');

    process.env.FD_PORTAL_DIR = portalDir;
    process.env.FD_PANEL_ENV_FILE = join(envDir, '.env');
    try {
      const { createS3Backup, restoreS3Backup } = await import('../s3-backup-service.js');
      const info = await createS3Backup({} as never, fakeSqlite());

      const dbPath = join(mkdtempSync(join(tmpdir(), 'fd-s3-')), 'data.db');
      await restoreS3Backup({} as never, dbPath, info.key);

      const outDir = `${dbPath}.portal-restore`;
      expect(existsSync(join(outDir, 'portal.db'))).toBe(true);
      expect(readFileSync(join(outDir, 'portal.env'), 'utf8')).toBe('PORTAL_ENCRYPTION_KEY=k\n');
      expect(readFileSync(join(outDir, 'panel.env'), 'utf8')).toBe('ENCRYPTION_KEY=e\n');
      // The staged data.db restore itself still happened.
      expect(existsSync(`${dbPath}.restore`)).toBe(true);
      void mkdirSync; // referenced to keep the import list honest
    } finally {
      delete process.env.FD_PORTAL_DIR;
      delete process.env.FD_PANEL_ENV_FILE;
    }
  });

  it('a portal.db WITHOUT portal.env is skipped loudly, not shipped undecryptable', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { default: Database } = await import('better-sqlite3');

    const portalDir = mkdtempSync(join(tmpdir(), 'fd-portal-'));
    const portalDb = new Database(join(portalDir, 'portal.db'));
    portalDb.exec('CREATE TABLE c (v TEXT)');
    portalDb.close();
    void writeFileSync; // no portal.env on purpose

    process.env.FD_PORTAL_DIR = portalDir;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { createS3Backup } = await import('../s3-backup-service.js');
      const { decryptAnyBackup } = await import('../backup-crypto.js');
      const info = await createS3Backup({} as never, fakeSqlite());

      const blob = stored.get(info.key.replace(/^frostdeploy\//, 'frostdeploy/'))!;
      const { files } = await decryptAnyBackup(Buffer.from(blob), 'pass1234');
      expect(files.map((f) => f.name)).not.toContain('portal.db');
      expect(err.mock.calls.some((c) => String(c[0]).includes('portal.env'))).toBe(true);
    } finally {
      err.mockRestore();
      delete process.env.FD_PORTAL_DIR;
    }
  });
});

describe('restoreS3Backup — nothing left lying around the data directory', () => {
  /*
   * validateSqliteFile opens the candidate, and a panel snapshot is a WAL-mode
   * database — so SQLite creates `<candidate>-wal`/`-shm` beside it, and a
   * read-only connection cannot remove them on close. The writer's `finally`
   * only ever deleted the candidate itself, so after a single restore the data
   * directory kept `data.db.candidate-wal` and `data.db.candidate-shm`
   * forever. They are empty files, junk rather than damage — except that a
   * `data.db.restore-*` next to a live panel reads as "a restore is in
   * progress", which is exactly the thing an operator must not be lied to
   * about mid-incident.
   */

  /** A real WAL-mode database, cut short: header intact, pages missing. */
  async function truncatedWalDatabase(): Promise<Buffer> {
    const { default: Database } = await import('better-sqlite3');
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const dir = mkdtempSync(join(tmpdir(), 'fd-src-'));
    const src = join(dir, 'src.db');
    const db = new Database(src);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE t (v TEXT)');
    const ins = db.prepare('INSERT INTO t (v) VALUES (?)');
    for (let i = 0; i < 50; i++) ins.run('x'.repeat(200) + String(i));
    db.close();
    const full = readFileSync(src);
    rmSync(dir, { recursive: true, force: true });
    return full.subarray(0, 4096 * 3);
  }

  it('leaves the data directory untouched when the download is rejected', async () => {
    const { restoreS3Backup } = await import('../s3-backup-service.js');
    const { encryptBackup } = await import('../backup-crypto.js');
    const { mkdtempSync, writeFileSync, readdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const key = 'frostdeploy/fd-backup-2026-08-14T00-00-00.db.enc';
    stored.set(key, await encryptBackup(await truncatedWalDatabase(), 'pass1234'));

    const dataDir = mkdtempSync(join(tmpdir(), 'fd-data-'));
    const dbPath = join(dataDir, 'data.db');
    writeFileSync(dbPath, 'the live database, which must survive untouched');

    await expect(restoreS3Backup({} as never, dbPath, key)).rejects.toThrow(
      /not a usable database/,
    );

    expect(readdirSync(dataDir)).toEqual(['data.db']);
  });

  /**
   * §6.5: гейт версии схемы. Снимок с БОЛЕЕ НОВОЙ панели проходит тройную
   * валидацию идеально — это настоящая, целая база, — а drizzle к базе впереди
   * журнала не применяет НИЧЕГО и не жалуется. Автооткат в index.ts срабатывает
   * только когда `runMigrations` БРОСАЕТ, поэтому такой случай он не ловит:
   * панель просто поднимается на схеме из будущего.
   */
  it('ОТКАЗЫВАЕТ снимку с более новой панели и ничего не стейджит', async () => {
    const { restoreS3Backup } = await import('../s3-backup-service.js');
    const { encryptBackup } = await import('../backup-crypto.js');
    const { default: Database } = await import('better-sqlite3');
    const { createDb, runMigrations } = await import('@fd/db');
    const { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } =
      await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    // Настоящая мигрированная база + одна запись в истории, которой у этой
    // сборки нет: ровно то, что придёт со снимка более новой панели.
    const srcDir = mkdtempSync(join(tmpdir(), 'fd-future-'));
    const srcPath = join(srcDir, 'future.db');
    {
      const { db, sqlite } = createDb(srcPath);
      runMigrations(db);
      sqlite.close();
    }
    {
      const conn = new Database(srcPath);
      conn.pragma('wal_checkpoint(TRUNCATE)');
      conn
        .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
        .run('hash-from-a-newer-panel', Date.now() + 60_000);
      conn.close();
    }
    const key = 'frostdeploy/fd-backup-2026-09-03T00-00-00.db.enc';
    stored.set(key, await encryptBackup(readFileSync(srcPath), 'pass1234'));
    rmSync(srcDir, { recursive: true, force: true });

    const dataDir = mkdtempSync(join(tmpdir(), 'fd-data-'));
    const dbPath = join(dataDir, 'data.db');
    writeFileSync(dbPath, 'the live database, which must survive untouched');

    await expect(restoreS3Backup({} as never, dbPath, key)).rejects.toThrow(/НОВЕЕ/);

    // Ни staged-файла, ни мусора: живая база осталась одна.
    expect(readdirSync(dataDir)).toEqual(['data.db']);
  });

  it('adds only the staged restore file when the download is accepted', async () => {
    const { createS3Backup, restoreS3Backup } = await import('../s3-backup-service.js');
    const { mkdtempSync, writeFileSync, readdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const info = await createS3Backup({} as never, fakeSqlite());

    const dataDir = mkdtempSync(join(tmpdir(), 'fd-data-'));
    const dbPath = join(dataDir, 'data.db');
    writeFileSync(dbPath, 'the live database');

    await restoreS3Backup({} as never, dbPath, info.key);

    expect(readdirSync(dataDir).sort()).toEqual(['data.db', 'data.db.restore']);
  });
});

describe('listS3Backups — pagination', () => {
  function contents(keys: string[]): string {
    return keys
      .map(
        (k) =>
          `<Contents><Key>${k}</Key><Size>10</Size>` +
          `<LastModified>2026-08-14T00:00:00.000Z</LastModified></Contents>`,
      )
      .join('');
  }

  function syntheticKeys(total: number): string[] {
    return Array.from(
      { length: total },
      (_, i) => `frostdeploy/fd-backup-2026-08-14T00-00-${String(i).padStart(2, '0')}.db.enc`,
    ).sort();
  }

  /**
   * Serve `total` keys in pages of `pageSize`, honouring exactly ONE
   * continuation parameter. For the two key-based dialects the dialect name is
   * the query parameter name, which is the point: `start-after` is the
   * documented ListObjectsV2 parameter, `key-marker` belongs to
   * ListObjectVersions and is only understood by some servers.
   */
  function paginate(
    total: number,
    pageSize: number,
    dialect: 'token' | 'key-marker' | 'start-after',
  ) {
    return (searchParams: URLSearchParams): string => {
      const all = syntheticKeys(total);
      const after =
        dialect === 'token'
          ? Number(searchParams.get('continuation-token') ?? '0')
          : all.findIndex((k) => k === searchParams.get(dialect)) + 1;
      const page = all.slice(after, after + pageSize);
      const truncated = after + pageSize < total;
      const next =
        dialect === 'token' && truncated
          ? `<NextContinuationToken>${after + pageSize}</NextContinuationToken>`
          : '';
      return (
        `<?xml version="1.0"?><ListBucketResult>` +
        `<IsTruncated>${truncated}</IsTruncated>${next}` +
        contents(page) +
        `</ListBucketResult>`
      );
    };
  }

  it.each(['token', 'key-marker', 'start-after'] as const)(
    'walks every page (%s dialect)',
    async (dialect) => {
      listOverride = paginate(2500, 1000, dialect);
      const { listS3Backups } = await import('../s3-backup-service.js');
      const listed = await listS3Backups({} as never);
      expect(listed).toHaveLength(2500);
    },
  );

  it('gives up at once when the server ignores our continuation, instead of spinning to the page cap', async () => {
    // `key-marker` is not a ListObjectsV2 parameter at all — ListObjectsV2 has
    // `continuation-token` and `start-after`; `key-marker` belongs to
    // ListObjectVersions/ListMultipartUploads. Most S3 servers silently ignore
    // query parameters they do not recognise, so against one of those the
    // fallback dialect re-fetched page one until MAX_LIST_PAGES: 1000 signed
    // requests and ~1M duplicate entries in memory before it finally threw.
    // That path is reached by GET /api/backups and by the daily prune.
    const stuck = syntheticKeys(2);
    listOverride = () =>
      `<?xml version="1.0"?><ListBucketResult><IsTruncated>true</IsTruncated>` +
      contents(stuck) +
      `</ListBucketResult>`;

    const { listS3Backups } = await import('../s3-backup-service.js');
    await expect(listS3Backups({} as never)).rejects.toThrow(/not advancing/i);

    // Two requests to notice, not a thousand.
    expect(seen.filter((s) => s.url.includes('list-type=2'))).toHaveLength(2);
  });
});
