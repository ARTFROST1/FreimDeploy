/**
 * Task П4: `frostdeploy reset-password` is the ONLY way back into a panel whose
 * password is lost — there is no email reset. Login moved from
 * `settings.admin_password_hash` to the `users` row in this task, so a CLI that
 * kept writing only the setting would have kept exiting 0 while changing
 * nothing the login path reads: the operator resets the password and is still
 * locked out, with a success message on screen.
 *
 * Drives the real `main()` (exported and guarded by `isMainModule()` so
 * importing it here does not also run it against the real DATABASE_PATH — same
 * pattern as `reencrypt.ts`, see `reencrypt-cli.test.ts`).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, runMigrations, sessions } from '@fd/db';
import { verifyPassword } from '../../lib/crypto.js';
import { createUser, ensureOwnerUser, getUserByUsername } from '../user-service.js';
import { createSession } from '../session-service.js';
import { getSetting } from '../settings-service.js';
import { listAudit } from '../audit-service.js';
import { main } from '../../../scripts/reset-password.js';

vi.setConfig({ testTimeout: 30_000 });

const NEW_PASSWORD = 'a brand new passphrase';

let dir: string;
let dbPath: string;
let savedArgv: string[];
let savedDbPath: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fd-reset-pw-'));
  dbPath = join(dir, 'data.db');
  savedArgv = process.argv;
  savedDbPath = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = dbPath;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  process.argv = savedArgv;
  if (savedDbPath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = savedDbPath;
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** Open the temp database the CLI wrote, for assertions. */
function reopen() {
  const { db, sqlite } = createDb(dbPath);
  // The CLI migrates on its own; seeding before the first run needs the schema
  // to exist already.
  runMigrations(db);
  return { db, close: () => sqlite.close() };
}

describe('reset-password CLI', () => {
  it('sets the password on the OWNER ROW, which is what login reads', async () => {
    // Seed an install with a known-different password.
    {
      const { db, close } = reopen();
      ensureOwnerUser(db, 'some-old-hash');
      close();
    }

    process.argv = ['node', 'reset-password.js', NEW_PASSWORD];
    await main();

    const { db, close } = reopen();
    const owner = getUserByUsername(db, 'owner')!;
    expect(await verifyPassword(NEW_PASSWORD, owner.passwordHash)).toBe(true);
    close();
  });

  it('keeps the legacy settings key in lockstep (rollback insurance)', async () => {
    {
      const { db, close } = reopen();
      ensureOwnerUser(db, 'some-old-hash');
      close();
    }

    process.argv = ['node', 'reset-password.js', NEW_PASSWORD];
    await main();

    const { db, close } = reopen();
    // A panel rolled back to a pre-wave build reads only this key. Leaving it
    // stale would mean the OLD password still opens root over SSH everywhere.
    const shadow = getSetting(db, 'admin_password_hash')!;
    expect(await verifyPassword(NEW_PASSWORD, shadow)).toBe(true);
    close();
  });

  it('creates the owner when the install never finished setup', async () => {
    // Migrations run on boot, so a database can exist with no user in it at all.
    process.argv = ['node', 'reset-password.js', NEW_PASSWORD];
    await main();

    const { db, close } = reopen();
    const owner = getUserByUsername(db, 'owner');
    expect(owner).not.toBeNull();
    expect(await verifyPassword(NEW_PASSWORD, owner!.passwordHash)).toBe(true);
    close();
  });

  it("revokes that account's sessions, and only that account's", async () => {
    let otherUserId = '';
    {
      const { db, close } = reopen();
      const owner = ensureOwnerUser(db, 'some-old-hash');
      createSession(db, { userId: owner.id });
      createSession(db, { userId: owner.id });
      const { user } = await createUser(db, { username: 'ivan', role: 'admin' });
      otherUserId = user.id;
      createSession(db, { userId: user.id });
      close();
    }

    process.argv = ['node', 'reset-password.js', NEW_PASSWORD];
    await main();

    const { db, close } = reopen();
    const rows = db.select().from(sessions).all();
    // The owner's two cookies are dead; ivan is still working.
    expect(rows).toHaveLength(1);
    expect(rows[0]!.userId).toBe(otherUserId);
    close();
  });

  /**
   * QA F-26. The reset changes a password and kills every live session of the
   * account, and used to leave NOTHING behind — verified on the stand, where a
   * reset of `qa-admin` produced no row at all while the owner's `user.disabled`
   * and `user.updated` right next to it were both recorded. The single most
   * security-relevant action in the system was the only unaccountable one.
   */
  describe('audit trail', () => {
    it('records the reset, naming the CLI honestly as the actor', async () => {
      {
        const { db, close } = reopen();
        const owner = ensureOwnerUser(db, 'some-old-hash');
        createSession(db, { userId: owner.id });
        createSession(db, { userId: owner.id });
        close();
      }

      process.argv = ['node', 'reset-password.js', NEW_PASSWORD];
      await main();

      const { db, close } = reopen();
      const [entry] = listAudit(db, { event: 'user.password_reset' });
      expect(entry).toBeDefined();
      // The actor is NOT `owner`: nobody logged in, and a journal read to answer
      // «кто» must not answer with an account that had no part in it. It is also
      // not `system`, which already means «панель сама, без человека».
      expect(entry!.username).toBe(`cli@${hostname()}`);
      // No session behind it, so no user_id and no IP to attribute it to.
      expect(entry!.userId).toBeNull();
      expect(entry!.ip).toBeNull();
      expect(entry!.details).toMatchObject({ target: 'owner', revoked: 2 });
      close();
    });

    it('carries no secret — not the password, not its hash', async () => {
      {
        const { db, close } = reopen();
        ensureOwnerUser(db, 'some-old-hash');
        close();
      }

      process.argv = ['node', 'reset-password.js', NEW_PASSWORD];
      await main();

      const { db, close } = reopen();
      const owner = getUserByUsername(db, 'owner')!;
      const serialised = JSON.stringify(listAudit(db, { event: 'user.password_reset' }));
      expect(serialised).not.toContain(NEW_PASSWORD);
      expect(serialised).not.toContain(owner.passwordHash);
      close();
    });

    it('marks the run that CREATED the owner row, which is a different fact', async () => {
      process.argv = ['node', 'reset-password.js', NEW_PASSWORD];
      await main();

      const { db, close } = reopen();
      expect(listAudit(db, { event: 'user.password_reset' })[0]!.details).toMatchObject({
        created: true,
        revoked: 0,
      });
      close();
    });

    /**
     * D-10: this command is the way back into a panel nobody can log into. A
     * journal that cannot be written must therefore cost it nothing — the
     * operator gets the reset AND the truth about the journal, never a refusal.
     */
    it('still resets the password when the journal cannot be written', async () => {
      {
        const { db, close } = reopen();
        ensureOwnerUser(db, 'some-old-hash');
        createSession(db, { userId: getUserByUsername(db, 'owner')!.id });
        close();
      }
      // A genuinely broken database, not a mock: the table is gone, and the
      // migrator will not put it back (the journal row says it is applied).
      {
        const { sqlite } = createDb(dbPath);
        sqlite.exec('DROP TABLE audit_log');
        sqlite.close();
      }
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      process.argv = ['node', 'reset-password.js', NEW_PASSWORD];
      await expect(main()).resolves.toBeUndefined();

      const { db, close } = reopen();
      // The whole job got done: new password on the row login reads, sessions
      // dead, shadow in step.
      expect(await verifyPassword(NEW_PASSWORD, getUserByUsername(db, 'owner')!.passwordHash)).toBe(
        true,
      );
      expect(db.select().from(sessions).all()).toHaveLength(0);
      expect(await verifyPassword(NEW_PASSWORD, getSetting(db, 'admin_password_hash')!)).toBe(true);
      close();

      // …and it said so out loud, so nobody later reads the journal's silence
      // as «сброса не было».
      expect(warn.mock.calls.flat().join('\n')).toContain('журнал');
    });
  });

  it('can target another account by name', async () => {
    {
      const { db, close } = reopen();
      ensureOwnerUser(db, 'owner-hash');
      await createUser(db, { username: 'ivan', role: 'admin' });
      close();
    }

    process.argv = ['node', 'reset-password.js', NEW_PASSWORD, 'ivan'];
    await main();

    const { db, close } = reopen();
    expect(await verifyPassword(NEW_PASSWORD, getUserByUsername(db, 'ivan')!.passwordHash)).toBe(
      true,
    );
    // The owner is untouched, and so is the shadow — which mirrors the OWNER's
    // hash, never the account that was just reset.
    expect(getSetting(db, 'admin_password_hash')).toBe('owner-hash');
    expect(await verifyPassword(NEW_PASSWORD, getSetting(db, 'admin_password_hash')!)).toBe(false);
    close();
  });
});
