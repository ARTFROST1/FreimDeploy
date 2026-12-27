import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { eq } from 'drizzle-orm';
import type { DbClient } from '@fd/db';
import { verifyPassword } from '../../lib/crypto.js';
import { getSetting, getDecryptedSetting, setSetting } from '../../services/settings-service.js';
import {
  createUser,
  deleteUser,
  ensureOwnerUser,
  generateOneTimePassword,
  getUserByUsername,
  countOwners,
  listUsers,
  setUserPassword,
  updateUser,
  recordTotpFailure,
  getTotpLockStatus,
  clearTotpFailures,
  TOTP_FAIL_THRESHOLD,
  TOTP_LOCK_MS,
  UsernameTakenError,
} from '../user-service.js';
import { beginTotpSetup, enableTotp, disableTotp, verifySecondFactor } from '../totp-service.js';
import { totpCode } from '../../lib/totp.js';

vi.setConfig({ testTimeout: 30_000 });

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

describe('createUser', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
  });

  it('generates a one-time password nobody chose', async () => {
    const { user, oneTimePassword } = await createUser(db, { username: 'ivan', role: 'operator' });
    expect(oneTimePassword.length).toBeGreaterThanOrEqual(20);
    const row = getUserByUsername(db, 'ivan')!;
    expect(await verifyPassword(oneTimePassword, row.passwordHash)).toBe(true);
    expect(user.role).toBe('operator');
    expect(user.disabled).toBe(false);
  });

  it('never returns the hash or the second-factor material to the caller', async () => {
    const { user } = await createUser(db, { username: 'ivan', role: 'admin' });
    expect(user).not.toHaveProperty('passwordHash');
    expect(user).not.toHaveProperty('totpSecretEnc');
    expect(user).not.toHaveProperty('totpRecoveryCodes');
  });

  it('lowercases the username and refuses a duplicate', async () => {
    await createUser(db, { username: 'Ivan', role: 'operator' });
    expect(getUserByUsername(db, 'ivan')).not.toBeNull();
    await expect(createUser(db, { username: 'IVAN', role: 'admin' })).rejects.toThrow(
      UsernameTakenError,
    );
  });

  it('one-time passwords do not repeat', () => {
    const seen = new Set(Array.from({ length: 50 }, () => generateOneTimePassword()));
    expect(seen.size).toBe(50);
  });

  it('the one-time alphabet has no look-alike characters (it gets typed by hand)', () => {
    const pw = Array.from({ length: 40 }, () => generateOneTimePassword()).join('');
    expect(pw).not.toMatch(/[0O1lI]/);
  });
});

describe('the owner shadow in settings (rollback insurance)', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
  });

  it('creating the owner writes settings.admin_password_hash too', async () => {
    // Review M2: `ensureOwnerUser` used to skip the mirror, so
    // `frostdeploy reset-password` on an install with no owner row wrote a row
    // the rolled-back panel could not see.
    const owner = ensureOwnerUser(db, 'hash-from-the-wizard');
    expect(owner.username).toBe('owner');
    expect(getSetting(db, 'admin_password_hash')).toBe('hash-from-the-wizard');
  });

  it('changing the OWNER password updates the legacy key in lockstep', async () => {
    const owner = ensureOwnerUser(db, 'initial-hash');
    setSetting(db, 'admin_password_hash', 'initial-hash');

    await setUserPassword(db, owner.id, 'a brand new passphrase');

    const shadow = getSetting(db, 'admin_password_hash')!;
    // The mirror is the CURRENT hash, verifiable with the new password. Letting
    // it go stale would mean a panel rolled back to a pre-wave build still
    // accepts the OLD password — root over SSH everywhere with a credential the
    // owner believes they rotated.
    expect(await verifyPassword('a brand new passphrase', shadow)).toBe(true);
    expect(await verifyPassword('initial-hash', shadow)).toBe(false);
  });

  it('changing a NON-owner password leaves the legacy key alone', async () => {
    ensureOwnerUser(db, 'owner-hash');
    setSetting(db, 'admin_password_hash', 'owner-hash');
    const { user } = await createUser(db, { username: 'ivan', role: 'admin' });

    await setUserPassword(db, user.id, 'ivans own passphrase');

    expect(getSetting(db, 'admin_password_hash')).toBe('owner-hash');
  });

  it('the owner enrolling a second factor mirrors it, disabling clears it', () => {
    const owner = ensureOwnerUser(db, 'owner-hash');
    const { secret } = beginTotpSetup(db, owner.id);
    const result = enableTotp(db, owner.id, totpCode(secret));
    expect(result.ok).toBe(true);

    expect(getSetting(db, 'totp_enabled')).toBe('true');
    // Stored encrypted under the same envelope, so a rolled-back panel reading
    // `settings.totp_secret` gets a working factor rather than a broken one.
    expect(getDecryptedSetting(db, 'totp_secret')).toBe(secret);
    expect(getSetting(db, 'totp_recovery_codes')).toBeTruthy();

    disableTotp(db, owner.id);
    expect(getSetting(db, 'totp_enabled')).toBe('false');
    expect(getSetting(db, 'totp_secret')).toBeNull();
    expect(getSetting(db, 'totp_recovery_codes')).toBeNull();
  });

  it('creating an account NAMED owner but not holding the role does NOT shadow it', async () => {
    // Review I2 drift path (a): the mirror used to key on the username alone, so
    // an account called `owner` with the `operator` role wrote its password into
    // the slot a rolled-back panel treats as the administrator's.
    setSetting(db, 'admin_password_hash', 'pre-existing');
    await createUser(db, { username: 'owner', role: 'operator', password: 'not-the-owner' });
    expect(getSetting(db, 'admin_password_hash')).toBeNull();
  });

  it('DEMOTING the owner clears the shadow instead of leaving it live', async () => {
    // Drift path (b): the row stops authorising anything, but the legacy key
    // kept admitting its password on a rolled-back panel.
    const owner = ensureOwnerUser(db, 'owner-hash');
    await createUser(db, { username: 'second', role: 'owner' }); // so the demotion is legal
    expect(getSetting(db, 'admin_password_hash')).toBe('owner-hash');

    updateUser(db, owner.id, { role: 'admin' });
    expect(getSetting(db, 'admin_password_hash')).toBeNull();
  });

  it('DISABLING the owner clears the shadow, re-enabling restores it', async () => {
    const owner = ensureOwnerUser(db, 'owner-hash');
    updateUser(db, owner.id, { disabled: true });
    expect(getSetting(db, 'admin_password_hash')).toBeNull();

    updateUser(db, owner.id, { disabled: false });
    expect(getSetting(db, 'admin_password_hash')).toBe('owner-hash');
  });

  it('DELETING the owner clears the shadow — a removed person must not keep a way in', async () => {
    // Drift path (c), the worst of the three: the account is gone from the
    // panel, and the legacy key still holds a hash that a rolled-back build
    // would happily accept.
    const owner = ensureOwnerUser(db, 'owner-hash');
    const { secret } = beginTotpSetup(db, owner.id);
    enableTotp(db, owner.id, totpCode(secret));
    expect(getSetting(db, 'admin_password_hash')).toBe('owner-hash');

    deleteUser(db, owner.id);

    // Every legacy credential key goes, not just the password: leaving the TOTP
    // material behind would hand a rolled-back panel a second factor for an
    // account that no longer exists.
    expect(getSetting(db, 'admin_password_hash')).toBeNull();
    expect(getSetting(db, 'totp_secret')).toBeNull();
    expect(getSetting(db, 'totp_enabled')).toBeNull();
    expect(getSetting(db, 'totp_recovery_codes')).toBeNull();
  });

  it('deleting a NON-owner leaves the shadow alone', async () => {
    ensureOwnerUser(db, 'owner-hash');
    const { user } = await createUser(db, { username: 'ivan', role: 'admin' });
    deleteUser(db, user.id);
    expect(getSetting(db, 'admin_password_hash')).toBe('owner-hash');
  });

  it("a non-owner's second factor never touches the legacy keys", async () => {
    ensureOwnerUser(db, 'owner-hash');
    const { user } = await createUser(db, { username: 'ivan', role: 'admin' });
    const { secret } = beginTotpSetup(db, user.id);
    enableTotp(db, user.id, totpCode(secret));

    expect(getSetting(db, 'totp_secret')).toBeNull();
    // Still the OWNER's state ('false' — they never enrolled), not ivan's.
    expect(getSetting(db, 'totp_enabled')).toBe('false');
  });
});

describe('second-factor lockout', () => {
  let db: DbClient;
  let userId: string;

  beforeEach(async () => {
    db = makeDb();
    const { user } = await createUser(db, { username: 'ivan', role: 'admin' });
    userId = user.id;
    const { secret } = beginTotpSetup(db, userId);
    enableTotp(db, userId, totpCode(secret));
  });

  it('accepts one login assertion and rejects its replay', () => {
    const secret = beginTotpSetupAgain(db, userId);
    const code = totpCode(secret);
    expect(enableTotp(db, userId, code).ok).toBe(true);
    expect(verifySecondFactor(db, userId, { totpCode: code }).ok).toBe(true);
    expect(verifySecondFactor(db, userId, { totpCode: code }).ok).toBe(false);
  });

  it('locks after the threshold and refuses even a CORRECT code while locked', () => {
    const secret = beginTotpSetupAgain(db, userId);
    for (let i = 0; i < TOTP_FAIL_THRESHOLD - 1; i++) {
      expect(verifySecondFactor(db, userId, { totpCode: '000000' }).locked).toBe(false);
    }
    const last = verifySecondFactor(db, userId, { totpCode: '000000' });
    expect(last.locked).toBe(true);
    expect(last.retryAfterSec).toBeGreaterThan(0);

    // Not an oracle: the right code is refused too, with `locked`, so the lock
    // cannot be probed for code correctness.
    const good = verifySecondFactor(db, userId, { totpCode: totpCode(secret) });
    expect(good.ok).toBe(false);
    expect(good.locked).toBe(true);
  });

  it('a successful verification clears the counter', () => {
    const secret = beginTotpSetupAgain(db, userId);
    verifySecondFactor(db, userId, { totpCode: '000000' });
    verifySecondFactor(db, userId, { totpCode: '000000' });
    expect(verifySecondFactor(db, userId, { totpCode: totpCode(secret) }).ok).toBe(true);
    // Counter reset: the next two misses must not tip an already-half-full
    // counter over the threshold.
    for (let i = 0; i < TOTP_FAIL_THRESHOLD - 1; i++) {
      expect(verifySecondFactor(db, userId, { totpCode: '000000' }).locked).toBe(false);
    }
  });

  it('the lock expires on its own after the window', () => {
    const now = Date.now();
    for (let i = 0; i < TOTP_FAIL_THRESHOLD; i++) recordTotpFailure(db, userId, now);
    expect(getTotpLockStatus(db, userId, now + 60_000).locked).toBe(true);
    expect(getTotpLockStatus(db, userId, now + TOTP_LOCK_MS + 1000).locked).toBe(false);
  });

  it('a miss AFTER the lock expired starts a fresh count, not an instant re-lock', () => {
    // Review M1: the counter was cumulative, so once the threshold had been
    // reached once, every later miss was still at-or-above it — a single
    // mistyped code an hour later re-locked the factor for another 15 minutes,
    // and the account stayed permanently one typo away from being shut out.
    const now = Date.now();
    for (let i = 0; i < TOTP_FAIL_THRESHOLD; i++) recordTotpFailure(db, userId, now);
    expect(getTotpLockStatus(db, userId, now).locked).toBe(true);

    const later = now + TOTP_LOCK_MS + 1000;
    expect(getTotpLockStatus(db, userId, later).locked).toBe(false);

    // One miss after the penalty was served must NOT lock again.
    expect(recordTotpFailure(db, userId, later).locked).toBe(false);
    expect(getTotpLockStatus(db, userId, later).locked).toBe(false);

    // It takes a whole fresh burst to lock again.
    for (let i = 0; i < TOTP_FAIL_THRESHOLD - 2; i++) {
      expect(recordTotpFailure(db, userId, later).locked).toBe(false);
    }
    expect(recordTotpFailure(db, userId, later).locked).toBe(true);
  });

  it('clearTotpFailures unlocks immediately', () => {
    const now = Date.now();
    for (let i = 0; i < TOTP_FAIL_THRESHOLD; i++) recordTotpFailure(db, userId, now);
    clearTotpFailures(db, userId);
    expect(getTotpLockStatus(db, userId, now).locked).toBe(false);
  });

  it('re-enrolling resets the counters — a fresh secret must not start locked', () => {
    const now = Date.now();
    for (let i = 0; i < TOTP_FAIL_THRESHOLD; i++) recordTotpFailure(db, userId, now);
    expect(getTotpLockStatus(db, userId, now).locked).toBe(true);
    beginTotpSetup(db, userId);
    expect(getTotpLockStatus(db, userId, now).locked).toBe(false);
  });

  /** Re-enrol and return the live secret (enrolment burns the old one). */
  function beginTotpSetupAgain(dbc: DbClient, id: string): string {
    const { secret } = beginTotpSetup(dbc, id);
    enableTotp(dbc, id, totpCode(secret));
    return secret;
  }
});

describe('roles and listing', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
  });

  it('countOwners tracks the owner role, not the username', async () => {
    ensureOwnerUser(db, 'h');
    expect(countOwners(db)).toBe(1);
    const { user } = await createUser(db, { username: 'second', role: 'owner' });
    expect(countOwners(db)).toBe(2);
    updateUser(db, user.id, { role: 'admin' });
    expect(countOwners(db)).toBe(1);
  });

  it('an unknown role is reported AS IS, not rounded to operator', async () => {
    // Review M4: coercing here contradicted the auth middleware, which passes
    // the stored string through so `roleHasPermission` can fail closed. Showing
    // an owner a tidy "Оператор" for a row that actually holds nothing is the
    // opposite of what the accounts page is for.
    const { user } = await createUser(db, { username: 'futureuser', role: 'operator' });
    db.update(schema.users).set({ role: 'superadmin' }).where(eq(schema.users.id, user.id)).run();
    expect(listUsers(db).find((u) => u.username === 'futureuser')!.role).toBe('superadmin');
  });

  it('listUsers is sorted by username and carries no secrets', async () => {
    await createUser(db, { username: 'zoe', role: 'operator' });
    await createUser(db, { username: 'anna', role: 'admin' });
    const list = listUsers(db);
    expect(list.map((u) => u.username)).toEqual(['anna', 'zoe']);
    expect(JSON.stringify(list)).not.toMatch(/passwordHash|totpSecret|recoveryCodes/i);
  });
});
