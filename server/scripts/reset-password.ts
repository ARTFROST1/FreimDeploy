/**
 * Reset a panel password from the server shell (the `frostdeploy
 * reset-password` CLI wraps this). The only recovery path when the password is
 * lost — the panel has no email reset.
 *
 * Run from the install dir with the app's .env loaded:
 *   node --import tsx server/scripts/reset-password.ts [newPassword] [username]
 *
 * Defaults to the `owner` account — the one the panel creates for its owner —
 * so the documented recovery command keeps its old one-argument shape. The
 * login FORM no longer has such a default: since F-25 it requires the name
 * explicitly. The difference is deliberate: whoever runs this already has a
 * shell on the panel host, so there is nothing left to disambiguate.
 *
 * Revokes every existing session of that account too, so a leaked cookie can't
 * outlive the reset (AUDIT T2.1).
 *
 * Writes `user.password_reset` to `audit_log` as `cli@<host>` (QA F-26). Not a
 * barrier — root on this host is past every barrier there is — but an
 * operational record: without it the most security-relevant action in the
 * system was the only unaccountable one, and whoever reconstructs the incident
 * sees a session disappear and a login with a new password appear, with no
 * cause in between.
 */
import { createInterface } from 'node:readline/promises';
import { createDb, runMigrations } from '@fd/db';
import { isMainModule } from '../src/lib/is-main-module.js';
import { hashPasswordSync } from '../src/lib/crypto.js';
import { AUDIT_EVENTS, recordCliAudit } from '../src/services/audit-service.js';
import { revokeSessionsForUser } from '../src/services/session-service.js';
import {
  ensureOwnerUser,
  getUserByUsername,
  setUserPasswordHash,
  OWNER_USERNAME,
} from '../src/services/user-service.js';

/**
 * Exported (rather than only reachable through the CLI guard below) so tests
 * can drive it against a temp database without spawning a subprocess — same
 * pattern as `reencrypt.ts`'s `main`.
 */
export async function main(): Promise<void> {
  let password = process.argv[2];
  const username = (process.argv[3] ?? OWNER_USERNAME).trim().toLowerCase();
  if (!password) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    password = await rl.question(`New password for "${username}" (min 8 chars): `);
    rl.close();
  }
  if (!password || password.length < 8) {
    console.error('✘ Password must be at least 8 characters.');
    process.exit(1);
  }

  const dbPath = process.env.DATABASE_PATH || './data.db';
  const { db, sqlite } = createDb(dbPath);
  runMigrations(db);

  // hashPasswordSync, not hashPassword: the latter became async when scrypt moved
  // off the event loop, and this line kept calling it WITHOUT await — so it stored
  // a Promise object and SQLite refused to bind it. That is the whole reason
  // hashPasswordSync exists (see crypto.ts): a CLI has no event loop to protect.
  const hash = hashPasswordSync(password);

  // Since task П4 login reads the `users` row, NOT `settings.admin_password_hash`.
  // Writing only the setting here would leave the documented lockout-recovery
  // command silently doing nothing — the operator would reset the password and
  // still be locked out. Both write paths below go through user-service, which
  // is what keeps the owner shadow (`settings.admin_password_hash`) in step —
  // review M2 caught the `ensureOwnerUser` branch skipping it.
  let user = getUserByUsername(db, username);
  let createdOwner = false;
  if (!user) {
    if (username !== OWNER_USERNAME) {
      console.error(
        `✘ No such account: "${username}". Existing accounts are listed in the panel under Настройки → Аккаунты.`,
      );
      sqlite.close();
      process.exit(1);
    }
    // An install whose migration ran before setup ever completed has no owner
    // row yet. Creating it here is the same thing the wizard would do, and it
    // is what makes this command a real way back in.
    user = ensureOwnerUser(db, hash);
    createdOwner = true;
  } else {
    setUserPasswordHash(db, user.id, hash);
  }

  const revoked = revokeSessionsForUser(db, user.id);

  // Order matters, and this is the reason it does: the journal entry is written
  // AFTER the password is already changed and the sessions are already gone.
  // This command is scenario D-10 — the single way back into a panel nobody can
  // log into — so an audit write that could refuse, throw or roll back the
  // reset would turn a recoverable lockout into a permanent one. `recordCliAudit`
  // never throws by contract; the try/catch is belt-and-braces on exactly the
  // path where belt-and-braces is warranted, and it deliberately breaks
  // audit-service's «callers must not wrap this» rule for that one reason.
  //
  // `details` carries no password, no hash and no session id — only who was
  // reset and how many cookies died with it. NB: the key cannot be called
  // `revokedSessions`, because `redactDetails` blanks any key whose NAME
  // contains `session`, and the count would land as `[redacted]`.
  let audited = false;
  try {
    audited = recordCliAudit(db, AUDIT_EVENTS.userPasswordReset, {
      target: username,
      revoked,
      // Only present when there was no such account before — an owner row
      // created by the recovery tool is a different fact from one reset.
      created: createdOwner || undefined,
    });
  } catch {
    audited = false;
  }

  sqlite.close();

  console.log(
    `✔ Password reset for "${username}". Revoked ${revoked} active session(s). Log in with the new password.`,
  );
  if (!audited) {
    // Said out loud rather than swallowed: the reset DID happen, and the person
    // who later reads the journal must not conclude from its silence that it
    // did not.
    console.warn(
      '⚠ Не удалось записать событие в журнал (audit_log) — пароль всё равно сброшен.\n' +
        '  Похоже, база панели повреждена или не мигрирована: проверьте её до входа.',
    );
  }
}

// Only run as a CLI when invoked directly, never when imported. isMainModule()
// compares REAL paths — see its doc comment for why a naive string compare
// silently no-ops when invoked through the release symlink (BKP-F9).
if (isMainModule(import.meta.url)) {
  void main();
}
