import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import {
  getAllSettings,
  setSetting,
  setEncryptedSetting,
  setGithubPatExpiry,
  getGithubPatExpiry,
  setGithubPatValid,
  getGithubPatValid,
  getGithubOnboarding,
  setGithubOnboarding,
} from '../settings-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

// setEncryptedSetting needs a key
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function createDb(): DbClient {
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

describe('getAllSettings — never leaks secrets (AUDIT T0.1)', () => {
  let db: DbClient;
  beforeEach(() => {
    db = createDb();
  });

  it('masks session_secret and admin_password_hash even though they are stored unencrypted', () => {
    setSetting(db, 'session_secret', 'super-secret-hmac-key');
    setSetting(db, 'admin_password_hash', 'scrypt$deadbeef');
    setSetting(db, 'backup_s3_region', 'ru-central1'); // non-sensitive, visible

    const all = getAllSettings(db);
    expect(all.session_secret).toBe('••••••••');
    expect(all.admin_password_hash).toBe('••••••••');
    expect(all.session_secret).not.toContain('super-secret');
    expect(all.backup_s3_region).toBe('ru-central1');
  });

  it('still masks encrypted settings', () => {
    setEncryptedSetting(db, 'github_pat', 'ghp_realtoken');
    expect(getAllSettings(db).github_pat).toBe('••••••••');
  });

  // Stage 6 task 1 review carry-over: backup-health.ts's external-watchdog
  // token hash was stored unencrypted (like admin_password_hash — a hash is
  // fine at rest) but was NOT in SENSITIVE_KEYS, so it leaked in cleartext
  // through GET /api/settings until this was added.
  it('masks backup_health_token_hash even though it is stored unencrypted', () => {
    setSetting(db, 'backup_health_token_hash', 'sha256-of-the-real-token');
    const all = getAllSettings(db);
    expect(all.backup_health_token_hash).toBe('••••••••');
    expect(all.backup_health_token_hash).not.toContain('sha256-of-the-real-token');
  });
});

describe('github_pat_expires_at — token expiry roundtrip', () => {
  let db: DbClient;
  beforeEach(() => {
    db = createDb();
  });

  it('returns null when nothing was ever stored', () => {
    expect(getGithubPatExpiry(db)).toBeNull();
  });

  it('stores and reads back an expiry date', () => {
    setGithubPatExpiry(db, '2026-10-27 12:00:00 UTC');
    expect(getGithubPatExpiry(db)).toBe('2026-10-27 12:00:00 UTC');
  });

  it('clears back to null', () => {
    setGithubPatExpiry(db, '2026-10-27 12:00:00 UTC');
    setGithubPatExpiry(db, null);
    expect(getGithubPatExpiry(db)).toBeNull();
  });
});

describe('github_pat_valid — cached validation flag', () => {
  let db: DbClient;
  beforeEach(() => {
    db = createDb();
  });

  it('returns null when never validated', () => {
    expect(getGithubPatValid(db)).toBeNull();
  });

  it('stores and reads back true/false', () => {
    setGithubPatValid(db, true);
    expect(getGithubPatValid(db)).toBe(true);
    setGithubPatValid(db, false);
    expect(getGithubPatValid(db)).toBe(false);
  });

  it('clears back to null', () => {
    setGithubPatValid(db, true);
    setGithubPatValid(db, null);
    expect(getGithubPatValid(db)).toBeNull();
  });
});

describe('github_onboarding — состояние первого запуска', () => {
  let db: DbClient;
  beforeEach(() => {
    db = createDb();
  });

  it('ключа нет — done: существующие установки не увидят онбординга', () => {
    expect(getGithubOnboarding(db)).toBe('done');
  });

  it('пишет и читает каждое из трёх состояний', () => {
    for (const s of ['pending', 'dismissed', 'done'] as const) {
      setGithubOnboarding(db, s);
      expect(getGithubOnboarding(db)).toBe(s);
    }
  });

  it('мусор в настройке читается как done, а не бросает', () => {
    setSetting(db, 'github_onboarding', 'whatever');
    expect(getGithubOnboarding(db)).toBe('done');
  });
});
