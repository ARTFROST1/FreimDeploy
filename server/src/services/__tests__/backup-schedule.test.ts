import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * The bug these tests exist for: `scheduleAutoBackup` was written, correct, and
 * never called. The live host ran for weeks in production with an EMPTY
 * /var/lib/frostdeploy/backups and no timer anywhere — a gap that survives code
 * review precisely because the function itself reads fine.
 *
 * So one test asserts the scheduler behaves, and one asserts it is actually
 * wired into startup. The second is the one that would have caught it.
 */

describe('local backups — no dead restore path', () => {
  it('does not export a restore that closes the live handle', async () => {
    // The removed restoreBackup() did sqlite.close() + copyFileSync over the
    // live database — the exact anti-pattern abandoned in AUDIT T2.4. Harmless
    // while unused, but a loaded gun: the next agent looking for "how do we
    // restore" would find it and wire it up. Restores go through the staged
    // path in @fd/db.
    const mod = await import('../backup-service.js');
    expect('restoreBackup' in mod).toBe(false);
  });
});

describe('scheduleAutoBackup — wiring', () => {
  it('is invoked from server startup, not merely exported', () => {
    // Deliberately a source-level assertion. Booting index.ts in a test would
    // start the HTTP listener and the job worker; the only thing worth pinning
    // here is that the call exists at all.
    const src = readFileSync(resolve(import.meta.dirname, '../../index.ts'), 'utf8');

    expect(src).toMatch(/scheduleAutoBackup\(sqlite\)/);
    expect(src).toMatch(/import \{ scheduleAutoBackup \}/);
  });
});

describe('scheduleAutoBackup — behaviour', () => {
  let dir: string;

  /** Minimal stand-in for better-sqlite3's backup surface. */
  function fakeSqlite(onBackup?: () => void) {
    return {
      pragma: vi.fn(),
      backup: vi.fn(async (path: string) => {
        onBackup?.();
        const { writeFileSync } = await import('node:fs');
        writeFileSync(path, 'snapshot');
      }),
    } as never;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fd-backup-sched-'));
    process.env.BACKUP_DIR = dir;
    vi.useFakeTimers();
    vi.resetModules();
  });

  afterEach(async () => {
    const { stopAutoBackup } = await import('../backup-service.js');
    stopAutoBackup();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.BACKUP_DIR;
  });

  it('takes a snapshot shortly after startup, not only 24h later', async () => {
    // Without this, every restart pushed the first backup another day out: on a
    // host restarted or updated daily, no backup would ever be written even with
    // the scheduler wired up.
    const { scheduleAutoBackup } = await import('../backup-service.js');
    scheduleAutoBackup(fakeSqlite());

    expect(readdirSync(dir)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(61_000);
    expect(readdirSync(dir).filter((f) => f.endsWith('.db'))).toHaveLength(1);
  });

  it('keeps running daily after the first snapshot', async () => {
    const { scheduleAutoBackup } = await import('../backup-service.js');
    scheduleAutoBackup(fakeSqlite());

    await vi.advanceTimersByTimeAsync(61_000);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);

    expect(readdirSync(dir).filter((f) => f.endsWith('.db')).length).toBeGreaterThanOrEqual(2);
  });

  it('survives a failing snapshot instead of taking the panel down', async () => {
    // An unhandled rejection inside a timer would kill the process — a full disk
    // must not be an outage.
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { scheduleAutoBackup } = await import('../backup-service.js');

    scheduleAutoBackup({
      pragma: vi.fn(),
      backup: vi.fn(() => Promise.reject(new Error('no space left on device'))),
    } as never);

    await vi.advanceTimersByTimeAsync(61_000);

    expect(err).toHaveBeenCalledWith(expect.stringContaining('FAILED'), expect.anything());
    err.mockRestore();
  });

  it('is idempotent — a second call does not double-schedule', async () => {
    const { scheduleAutoBackup } = await import('../backup-service.js');
    let calls = 0;
    const sqlite = fakeSqlite(() => calls++);

    scheduleAutoBackup(sqlite);
    scheduleAutoBackup(sqlite);

    await vi.advanceTimersByTimeAsync(61_000);
    expect(calls).toBe(1);
  });
});
