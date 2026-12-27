import { mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { Database as SqliteDatabase } from 'better-sqlite3';

const BACKUP_DIR = process.env.BACKUP_DIR || '/var/lib/frostdeploy/backups';
const MAX_BACKUPS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface BackupInfo {
  id: string;
  filename: string;
  date: string;
  size: number;
}

function ensureBackupDir(): void {
  mkdirSync(BACKUP_DIR, { recursive: true });
}

function formatTimestamp(date: Date): string {
  const y = date.getFullYear();
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const h = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  const s = String(date.getSeconds()).padStart(2, '0');
  return `${y}${mo}${d}-${h}${mi}${s}`;
}

export function listBackups(): BackupInfo[] {
  ensureBackupDir();

  return readdirSync(BACKUP_DIR)
    .filter((f) => f.startsWith('data-') && f.endsWith('.db'))
    .map((filename) => {
      const filePath = join(BACKUP_DIR, filename);
      const stat = statSync(filePath);
      const id = filename.replace(/\.db$/, '');
      const match = filename.match(/^data-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.db$/);
      const date = match
        ? `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}`
        : stat.mtime.toISOString();
      return { id, filename, date, size: stat.size };
    })
    .sort((a, b) => b.date.localeCompare(a.date));
}

export async function createBackup(sqlite: SqliteDatabase): Promise<BackupInfo> {
  ensureBackupDir();

  const now = new Date();
  const ts = formatTimestamp(now);
  const filename = `data-${ts}.db`;
  const targetPath = join(BACKUP_DIR, filename);

  // Checkpoint WAL for minimal backup size
  sqlite.pragma('wal_checkpoint(TRUNCATE)');

  // Online Backup API — consistent snapshot even during active writes
  await sqlite.backup(targetPath);

  rotateBackups();

  const stat = statSync(targetPath);
  return {
    id: filename.replace(/\.db$/, ''),
    filename,
    date: now.toISOString(),
    size: stat.size,
  };
}

export function rotateBackups(maxKeep: number = MAX_BACKUPS): void {
  const backups = listBackups();
  if (backups.length <= maxKeep) return;

  for (const backup of backups.slice(maxKeep)) {
    unlinkSync(join(BACKUP_DIR, backup.filename));
  }
}

let autoBackupTimer: ReturnType<typeof setInterval> | null = null;
let initialBackupTimer: ReturnType<typeof setTimeout> | null = null;
/** Long enough for migrations and the worker to settle, short enough to be sure. */
const INITIAL_BACKUP_DELAY_MS = 60_000;

/**
 * Daily local snapshots of data.db.
 *
 * This function existed, was correct, and was NEVER CALLED — so the panel had no
 * local backups at all. Confirmed on the live host: /var/lib/frostdeploy/backups
 * was empty after weeks of production use, with no timer anywhere. The kind of
 * gap that survives review precisely because the code reads fine.
 *
 * The delayed first run is not decoration. `setInterval` alone fires 24h after
 * start, so every restart pushed the first backup another day out — on a host
 * updated or restarted at least daily, no backup would ever have been written
 * even once the scheduler was wired up.
 */
export function scheduleAutoBackup(sqlite: SqliteDatabase): void {
  if (autoBackupTimer) return;

  const run = async (label: string) => {
    try {
      const info = await createBackup(sqlite);
      console.log(`[backup] ${label} created: ${info.filename}`);
    } catch (err) {
      // Never throw from a timer: an unhandled rejection here would take the
      // whole panel down over a full disk.
      console.error(`[backup] ${label} FAILED:`, err);
    }
  };

  initialBackupTimer = setTimeout(() => void run('Startup backup'), INITIAL_BACKUP_DELAY_MS);
  initialBackupTimer.unref();

  autoBackupTimer = setInterval(() => void run('Auto-backup'), DAY_MS);
  // Don't prevent process exit
  autoBackupTimer.unref();
}

/** Test hook: clears both timers so a suite does not leak them between cases. */
export function stopAutoBackup(): void {
  if (autoBackupTimer) clearInterval(autoBackupTimer);
  if (initialBackupTimer) clearTimeout(initialBackupTimer);
  autoBackupTimer = null;
  initialBackupTimer = null;
}
