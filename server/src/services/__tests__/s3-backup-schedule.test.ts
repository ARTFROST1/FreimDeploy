import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createServer, type Server } from 'node:http';

/**
 * The bug: scheduleS3Backup was a bare setInterval(24h). Every restart pushed
 * the first upload another day out, and the panel host is restarted by every
 * release — so the only copy that survives losing the host never left. The
 * local scheduler already carries this fix (INITIAL_BACKUP_DELAY_MS); this one
 * did not, and nothing tested it.
 */
describe('scheduleS3Backup — wiring', () => {
  it('is invoked from server startup', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../../index.ts'), 'utf8');
    expect(src).toMatch(/scheduleS3Backup\(db, sqlite\)/);
  });
});

describe('scheduleS3Backup — behaviour', () => {
  /*
   * The brief's original test observed the first run via
   * `vi.spyOn(mod, 'createS3Backup')`. That does not intercept here:
   * scheduleS3Backup's `run()` closure calls the module-local binding of
   * createS3Backup directly, not `mod.createS3Backup`, so the spy on the
   * exported property never sees the call under vitest's ESM transform
   * (confirmed empirically — the spy stayed at 0 calls while the real upload
   * ran, and only failed for the unrelated reason that the fake sqlite stub
   * had no `pragma`). Per the brief's step 4, the fix is to observe an honest
   * external effect instead: the actual HTTP PUT against a local mock S3,
   * using the same fixture style as s3-backup-service.test.ts. This cannot
   * silently decouple from the scheduler's real behaviour the way a spy on
   * an unused binding can.
   */
  let server: Server;
  let endpoint = '';
  const seen: { method: string; url: string }[] = [];

  /**
   * A bucket name unique to each test, and the reason this file used to flake.
   *
   * `stopS3Backup()` cancels the TIMERS; it does not await an upload already
   * in flight, and it has no business doing so (a shutdown that blocks on a
   * network round trip is a worse product than one that abandons it). So the
   * previous test's real HTTP request could land on the shared mock server
   * AFTER `seen.length = 0` in the next test's beforeEach, and an assertion
   * like `expect(seen).toHaveLength(0)` would fail for something the test
   * under it never did.
   *
   * The URLs are path-style (`<endpoint>/<bucket>/<key>` — s3BaseUrl), so
   * giving each test its own bucket makes every request self-identifying and
   * a straggler simply invisible to the test it wandered into. Test-only fix:
   * production code is untouched.
   */
  let bucket = '';
  let bucketCounter = 0;
  const mine = (): { method: string; url: string }[] =>
    seen.filter((r) => r.url.includes(`/${bucket}/`) || r.url.includes(`/${bucket}?`));

  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push({ method: req.method ?? '', url: req.url ?? '' });
      if (req.method === 'PUT') {
        req.resume();
        req.on('end', () => res.writeHead(200).end());
        return;
      }
      if (req.method === 'DELETE') {
        res.writeHead(204).end();
        return;
      }
      // Listing (used by pruneS3Backups after every upload) — empty bucket.
      res
        .writeHead(200, { 'content-type': 'application/xml' })
        .end(
          '<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>',
        );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    endpoint = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  });

  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  /** Minimal stand-in for better-sqlite3 that writes a real tiny database. */
  function fakeSqlite() {
    return {
      pragma: vi.fn(),
      backup: async (p: string) => {
        const { default: Database } = await import('better-sqlite3');
        const db = new Database(p);
        db.exec('CREATE TABLE t (v TEXT)');
        db.close();
      },
    } as never;
  }

  beforeEach(() => {
    seen.length = 0;
    bucket = `bucket-${++bucketCounter}`;
    vi.useFakeTimers();
    vi.resetModules();
  });

  afterEach(async () => {
    const { stopS3Backup } = await import('../s3-backup-service.js');
    stopS3Backup();
    vi.useRealTimers();
  });

  it('uploads shortly after startup, not only 24h later', async () => {
    vi.doMock('../settings-service.js', () => ({
      getSetting: (_d: unknown, k: string) =>
        ({
          backup_s3_endpoint: endpoint,
          backup_s3_region: 'ru-central-1',
          backup_s3_bucket: bucket,
        })[k] ?? null,
      getDecryptedSetting: () => 'x',
    }));
    const mod = await import('../s3-backup-service.js');

    mod.scheduleS3Backup({} as never, fakeSqlite());
    expect(mine().some((r) => r.method === 'PUT')).toBe(false);

    // advanceTimersByTimeAsync fires the mocked setTimeout callback, but the
    // upload it kicks off is real network I/O (a real TCP round trip to the
    // mock server above) that does not settle within a single fake-timer
    // tick. vi.waitFor bridges that: it keeps advancing fake time in small
    // steps while giving the real socket callbacks room to land.
    await vi.advanceTimersByTimeAsync(91_000);
    await vi.waitFor(
      () => {
        expect(mine().filter((r) => r.method === 'PUT')).toHaveLength(1);
      },
      { timeout: 5000, interval: 20 },
    );

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    await vi.waitFor(
      () => {
        expect(mine().filter((r) => r.method === 'PUT')).toHaveLength(2);
      },
      { timeout: 5000, interval: 20 },
    );
  });

  it('does nothing when backup is not configured', async () => {
    vi.doMock('../settings-service.js', () => ({
      getSetting: () => null,
      getDecryptedSetting: () => null,
    }));
    const mod = await import('../s3-backup-service.js');

    mod.scheduleS3Backup({} as never, fakeSqlite());
    await vi.advanceTimersByTimeAsync(91_000);

    expect(mine()).toHaveLength(0);
  });

  it('survives a run that throws instead of taking the panel down', async () => {
    // The S3 analogue of backup-service.ts's "survives a failing snapshot".
    // `isBackupConfigured(db)` is a SYNCHRONOUS better-sqlite3 read sitting
    // OUTSIDE the promise chain's .catch(): SQLITE_CORRUPT, SQLITE_BUSY or a
    // closed handle throws straight out of the timer callback, and an uncaught
    // exception in a timer takes the whole process with it. Principle 4 of the
    // spec: a backup has no right to bring the site down.
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.doMock('../settings-service.js', () => ({
      getSetting: () => {
        throw new Error('SQLITE_CORRUPT: database disk image is malformed');
      },
      getDecryptedSetting: () => null,
    }));
    const mod = await import('../s3-backup-service.js');

    mod.scheduleS3Backup({} as never, fakeSqlite());

    // An exception escaping the timer callback surfaces here as a rejection;
    // in production it is an uncaught exception and the process is gone.
    let escaped: unknown = null;
    await vi.advanceTimersByTimeAsync(91_000).catch((e: unknown) => {
      escaped = e;
    });
    expect(escaped).toBeNull();

    expect(err).toHaveBeenCalledWith(expect.stringContaining('FAILED'), expect.anything());
    expect(mine()).toHaveLength(0);
    err.mockRestore();
  });

  it('is idempotent — a second call does not double-schedule', async () => {
    // Mirrors scheduleAutoBackup's own idempotency test (backup-schedule.test.ts).
    // Without the `if (timer) return;` guard, a second call would add a
    // second pair of timers, and both duplicates fire on the exact same
    // schedule (both started at t=0), so a broken guard would show up here
    // as 2 PUTs, not 1 — same timing window as the "uploads" test above.
    vi.doMock('../settings-service.js', () => ({
      getSetting: (_d: unknown, k: string) =>
        ({
          backup_s3_endpoint: endpoint,
          backup_s3_region: 'ru-central-1',
          backup_s3_bucket: bucket,
        })[k] ?? null,
      getDecryptedSetting: () => 'x',
    }));
    const mod = await import('../s3-backup-service.js');
    const sqlite = fakeSqlite();

    mod.scheduleS3Backup({} as never, sqlite);
    mod.scheduleS3Backup({} as never, sqlite);

    await vi.advanceTimersByTimeAsync(91_000);
    await vi.waitFor(
      () => {
        expect(mine().filter((r) => r.method === 'PUT')).toHaveLength(1);
      },
      { timeout: 5000, interval: 20 },
    );
  });
});
