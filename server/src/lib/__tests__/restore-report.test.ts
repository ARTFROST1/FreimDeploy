import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, runMigrations } from '@fd/db';
import { getSetting, setSetting } from '../../services/settings-service.js';
import {
  clearPendingRestoreKey,
  recordRestoreFailure,
  PENDING_RESTORE_KEY,
  LAST_RESTORE_FAILURE_KEY,
  type RestoreFailure,
} from '../restore-report.js';

process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

/**
 * A rolled-back restore used to be invisible to the person who asked for it:
 * the route answers "Server will restart", the panel comes back with the OLD
 * data, and the only record anywhere is a journald line. The minimum bar is
 * that the fact lands in the panel's own state.
 */

let tmp: string;
let dbPath: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'fd-restore-report-'));
  dbPath = join(tmp, 'data.db');
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function migratedDb(): void {
  const { db, sqlite } = createDb(dbPath);
  runMigrations(db);
  sqlite.close();
}

describe('recordRestoreFailure', () => {
  it('records when, which snapshot and why, readable from the panel state afterwards', () => {
    migratedDb();
    // The route leaves this note in the database it is about to displace —
    // which is the one a rollback brings back, and therefore the one being
    // written here.
    {
      const { db, sqlite } = createDb(dbPath);
      setSetting(db, PENDING_RESTORE_KEY, 'frostdeploy/fd-backup-2026-08-14T03-00-00.db.enc');
      sqlite.close();
    }

    const failure = recordRestoreFailure(dbPath, 'no such table: services');

    expect(failure).toMatchObject({
      key: 'frostdeploy/fd-backup-2026-08-14T03-00-00.db.enc',
      reason: 'no such table: services',
    });
    expect(Date.parse(failure?.at ?? '')).not.toBeNaN();

    const { db, sqlite } = createDb(dbPath);
    const stored = JSON.parse(getSetting(db, LAST_RESTORE_FAILURE_KEY) ?? 'null') as RestoreFailure;
    sqlite.close();
    expect(stored).toEqual(failure);
  });

  it('falls back to "unknown" rather than losing the record when no key was staged', () => {
    migratedDb();

    const failure = recordRestoreFailure(dbPath, 'migration 0022 failed');

    expect(failure).toMatchObject({ key: 'unknown', reason: 'migration 0022 failed' });
  });

  it('returns null instead of throwing on a database it cannot write', () => {
    // It runs one line before process.exit(1) on an already-failing boot:
    // turning a bad boot into a worse one over a log entry is the wrong trade.
    expect(recordRestoreFailure(join(tmp, 'no-such-dir', 'data.db'), 'whatever')).toBeNull();
  });
});

/**
 * §6.5: `restore_pending_key` клали перед рестартом, читали только при откате
 * и не удаляли НИКОГДА. Ключ переживает свой смысл в обе стороны:
 *   * на откате маршрут пишет его best-effort (у него `setSetting` в
 *     try/catch и на провале только логирует), поэтому следующий откат, у
 *     которого записи не случилось, уверенно назвал бы СТАРЫЙ снимок;
 *   * на успехе живая база — это восстановленный снимок, и лежащий в нём ключ
 *     пришёл из того, что делали ДО его снятия.
 */
describe('restore_pending_key снимается после использования (§6.5)', () => {
  it('recordRestoreFailure убирает ключ, который только что прочитал', () => {
    migratedDb();
    {
      const { db, sqlite } = createDb(dbPath);
      setSetting(db, PENDING_RESTORE_KEY, 'snapshot-A');
      sqlite.close();
    }

    expect(recordRestoreFailure(dbPath, 'boom')).toMatchObject({ key: 'snapshot-A' });

    const { db, sqlite } = createDb(dbPath);
    expect(getSetting(db, PENDING_RESTORE_KEY)).toBeNull();
    sqlite.close();
  });

  it('второй откат БЕЗ новой записи ключа не называет прошлый снимок', () => {
    migratedDb();
    {
      const { db, sqlite } = createDb(dbPath);
      setSetting(db, PENDING_RESTORE_KEY, 'snapshot-A');
      sqlite.close();
    }
    recordRestoreFailure(dbPath, 'first');

    // Маршрут не смог записать ключ (диск, гонка — он это только логирует).
    const second = recordRestoreFailure(dbPath, 'second');
    expect(second?.key).toBe('unknown');
  });

  it('clearPendingRestoreKey снимает ключ, унаследованный из самого снимка', () => {
    migratedDb();
    const { db, sqlite } = createDb(dbPath);
    setSetting(db, PENDING_RESTORE_KEY, 'inherited-from-the-snapshot');
    clearPendingRestoreKey(db);
    expect(getSetting(db, PENDING_RESTORE_KEY)).toBeNull();
    sqlite.close();
  });

  it('clearPendingRestoreKey не бросает на закрытой базе — это уборка, не операция', () => {
    migratedDb();
    const { db, sqlite } = createDb(dbPath);
    sqlite.close();
    expect(() => clearPendingRestoreKey(db)).not.toThrow();
  });
});
