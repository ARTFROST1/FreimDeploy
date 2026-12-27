/**
 * Re-encrypt every stored secret under the current ENCRYPTION_KEY.
 *
 * Two jobs:
 *   1. Rotate the key. Put the new one in ENCRYPTION_KEY, keep the previous one
 *      in ENCRYPTION_KEY_OLD, run this, then drop ENCRYPTION_KEY_OLD.
 *   2. Upgrade legacy `iv.ct.tag` values to the versioned `v1.<kid>.…` envelope,
 *      which is what makes (1) resumable at all.
 *
 * Run from the install dir with the app's .env loaded:
 *   node --import tsx server/scripts/reencrypt.ts [--dry-run]
 *
 * SAFE TO INTERRUPT, and that is the point. Each value is rewritten in its own
 * transaction, and every ciphertext carries the id of the key that sealed it — so
 * a run killed half way leaves a database where some rows are on the new key and
 * some on the old, and BOTH still open as long as ENCRYPTION_KEY_OLD is present.
 * Just run it again. The previous format had no key id, which is precisely why
 * rotation was never offered: an interrupted rotation was unrecoverable.
 *
 * Rotating the key does NOT re-encrypt backups already in S3 — those stay sealed
 * under the backup passphrase, which is a separate secret (see backup-crypto.ts).
 *
 * Review fix (task П3 M3): this script did not know about ANY column added
 * after it was first written — `github_apps` (task П3) and
 * `projects.webhook_secret` (task П1) were both missing, meaning a key
 * rotation silently left them unreadable under the old key with no warning.
 * `env_variables.encrypted_value` was ALSO missing despite predating both —
 * db.md invariant 5 lists env vars as encrypted-at-rest, and
 * project-service.ts's read/write path uses the exact same `encrypt`/
 * `decrypt` envelope as everything else here, so it belongs in the same
 * resumable rotation, not a separate follow-up.
 *
 * Task П4 adds `users.totp_secret_enc` — the per-account second factor moved
 * out of `settings.totp_secret` into a column, and a column this script does
 * not know about is a 2FA lockout waiting for the next key rotation.
 *
 * Task П6 adds `databases.password_enc` — the managed Postgres role's
 * password, in the same commit as the column itself.
 *
 * QA F-26: a completed run writes `secrets.reencrypted` to `audit_log` as
 * `cli@<host>`. This tool rewrites every secret the panel holds, and «после
 * какой-то ночи ничего не расшифровывается» is a real incident whose first
 * question is «а ключ вообще меняли, и когда». The key id in `details` is the
 * public half of that answer — it is already stored in cleartext inside every
 * ciphertext envelope (`v1.<kid>.…`), so recording it reveals nothing new.
 */
import { eq, isNotNull } from 'drizzle-orm';
import {
  createDb,
  runMigrations,
  settings,
  sshKeys,
  githubApps,
  projects,
  envVariables,
  users,
  databases,
} from '@fd/db';
import { encrypt, decrypt, keyId, ciphertextKeyId, isLegacyCiphertext } from '../src/lib/crypto.js';
import { getEncryptionKey, getFallbackEncryptionKeys } from '../src/services/settings-service.js';
import { AUDIT_EVENTS, recordCliAudit } from '../src/services/audit-service.js';
import { isMainModule } from '../src/lib/is-main-module.js';

interface Counts {
  converted: number;
  alreadyCurrent: number;
  failed: number;
}

function describe(value: string): string {
  if (isLegacyCiphertext(value)) return 'legacy';
  return ciphertextKeyId(value) ?? 'unknown';
}

/**
 * Exported (rather than only reachable via the CLI guard below) so tests can
 * drive it directly against a temp database without spawning a subprocess —
 * same pattern as `fd-snapshot.ts`'s `runSnapshotCli`.
 */
export async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const key = getEncryptionKey();
  const fallbacks = getFallbackEncryptionKeys();
  const currentKid = keyId(key);

  console.log(`Current ENCRYPTION_KEY id: ${currentKid}`);
  console.log(
    fallbacks.length
      ? `ENCRYPTION_KEY_OLD present (id ${keyId(fallbacks[0]!)}) — values sealed with it will be converted`
      : 'ENCRYPTION_KEY_OLD not set — only legacy values and values already on this key can be read',
  );
  if (dryRun) console.log('DRY RUN — nothing will be written\n');

  const dbPath = process.env.DATABASE_PATH || './data.db';
  const { db, sqlite } = createDb(dbPath);
  runMigrations(db);

  const counts: Counts = { converted: 0, alreadyCurrent: 0, failed: 0 };

  /** Shared per-row logic: skip what is current, convert what is not. */
  function handle(label: string, value: string, write: (next: string) => void): void {
    if (ciphertextKeyId(value) === currentKid) {
      counts.alreadyCurrent++;
      return;
    }
    try {
      const plaintext = decrypt(value, key, fallbacks);
      if (!dryRun) write(encrypt(plaintext, key));
      counts.converted++;
      console.log(`  ✔ ${label} (${describe(value)} → ${currentKid})`);
    } catch (err) {
      counts.failed++;
      // Never print the value: it is a secret even when it cannot be opened.
      console.error(`  ✘ ${label} (${describe(value)}): ${(err as Error).message}`);
    }
  }

  console.log('settings (is_encrypted = 1):');
  for (const row of db.select().from(settings).where(eq(settings.isEncrypted, true)).all()) {
    handle(row.key, row.value, (next) => {
      db.update(settings).set({ value: next }).where(eq(settings.key, row.key)).run();
    });
  }

  console.log('ssh_keys:');
  for (const row of db.select().from(sshKeys).all()) {
    handle(`${row.name} (${row.id})`, row.encryptedPrivateKey, (next) => {
      db.update(sshKeys).set({ encryptedPrivateKey: next }).where(eq(sshKeys.id, row.id)).run();
    });
  }

  // github_apps (task П3): three secret columns on the single config row —
  // client_secret_enc, webhook_secret_enc, pem_enc.
  console.log('github_apps:');
  for (const row of db.select().from(githubApps).all()) {
    handle(`client_secret (${row.id})`, row.clientSecretEnc, (next) => {
      db.update(githubApps).set({ clientSecretEnc: next }).where(eq(githubApps.id, row.id)).run();
    });
    handle(`webhook_secret (${row.id})`, row.webhookSecretEnc, (next) => {
      db.update(githubApps).set({ webhookSecretEnc: next }).where(eq(githubApps.id, row.id)).run();
    });
    handle(`pem (${row.id})`, row.pemEnc, (next) => {
      db.update(githubApps).set({ pemEnc: next }).where(eq(githubApps.id, row.id)).run();
    });
  }

  // projects.webhook_secret (task П1): nullable — only rows that ever issued
  // one carry a value.
  console.log('projects.webhook_secret:');
  for (const row of db.select().from(projects).where(isNotNull(projects.webhookSecret)).all()) {
    handle(`${row.name} (${row.id})`, row.webhookSecret!, (next) => {
      db.update(projects).set({ webhookSecret: next }).where(eq(projects.id, row.id)).run();
    });
  }

  // users.totp_secret_enc (task П4): per-account TOTP secret, nullable — only
  // rows with an enrolled (or half-enrolled) second factor carry one. Same
  // envelope as everything else here; forgetting it would mean a key rotation
  // silently locks every 2FA account out at the next login, which is the exact
  // class of miss the П3 review found for github_apps.
  console.log('users.totp_secret_enc:');
  for (const row of db.select().from(users).where(isNotNull(users.totpSecretEnc)).all()) {
    handle(`${row.username} (${row.id})`, row.totpSecretEnc!, (next) => {
      db.update(users).set({ totpSecretEnc: next }).where(eq(users.id, row.id)).run();
    });
  }

  // env_variables.encrypted_value: predates both of the above, was simply
  // never added here — same envelope, same rotation, no reason to be a
  // separate script or a follow-up.
  console.log('env_variables:');
  for (const row of db.select().from(envVariables).all()) {
    handle(`${row.key} (${row.id})`, row.encryptedValue, (next) => {
      db.update(envVariables)
        .set({ encryptedValue: next })
        .where(eq(envVariables.id, row.id))
        .run();
    });
  }

  // databases.password_enc (task П6): the managed Postgres role's password.
  // Losing it does not lose the DATA, but it does lose the only copy of the
  // credential in `DATABASE_URL` — the panel would have to re-password the
  // role and redeploy the site to bring it back up. Added in the same commit
  // as the column, per db.md invariant 5.
  console.log('databases.password_enc:');
  for (const row of db.select().from(databases).all()) {
    handle(`${row.dbName} (${row.id})`, row.passwordEnc, (next) => {
      db.update(databases).set({ passwordEnc: next }).where(eq(databases.id, row.id)).run();
    });
  }

  // Journal before the handle closes, and only when something was actually
  // rewritten: a dry run changed nothing, and a run that found every value
  // already on the current key is a no-op an investigator does not need. A
  // failed run that still converted SOMETHING does get a row — a half-rotated
  // database is precisely the state worth having on record. Best-effort like
  // every other audit write: the rotation has already happened by this point,
  // so nothing here may fail it.
  let audited = true;
  if (!dryRun && counts.converted > 0) {
    audited = recordCliAudit(db, AUDIT_EVENTS.secretsReencrypted, {
      converted: counts.converted,
      alreadyCurrent: counts.alreadyCurrent,
      failed: counts.failed,
      keyId: currentKid,
    });
  }

  sqlite.close();

  if (!audited) {
    console.warn(
      '⚠ Не удалось записать событие в журнал (audit_log) — перешифрование всё равно выполнено.',
    );
  }

  console.log(
    `\n${dryRun ? 'Would convert' : 'Converted'}: ${counts.converted}, ` +
      `already current: ${counts.alreadyCurrent}, failed: ${counts.failed}`,
  );

  if (counts.failed > 0) {
    console.error(
      '\n✘ Some values could not be decrypted. Do NOT remove ENCRYPTION_KEY_OLD yet —\n' +
        '  set it to the key those values were sealed with and run this again.',
    );
    process.exit(1);
  }
  if (!dryRun && counts.converted > 0) {
    console.log(
      '\n✔ Done. Now remove ENCRYPTION_KEY_OLD from the environment and restart the panel.\n' +
        '  Keep the new ENCRYPTION_KEY in your password manager — without it the database\n' +
        '  and every backup of it are unreadable (docs/runbooks/08-secrets.md).',
    );
  }
}

// Only run as a CLI when invoked directly, never when imported — importing
// this module for its tests must not also run it against the real
// DATABASE_PATH. isMainModule() compares REAL paths (see its doc comment for
// why a naive `import.meta.url === argv[1]` string compare silently no-ops
// when invoked through the release symlink, BKP-F9).
if (isMainModule(import.meta.url)) {
  void main();
}
