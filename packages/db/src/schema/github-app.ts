import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { randomHex } from '../utils';

/**
 * Single-row table: at most one GitHub App is configured for this panel
 * install (task П3, ROADMAP §4.1 "GitHub App вместо PAT"). The row is
 * written once by the manifest-flow callback (`server/src/services/
 * github-app-service.ts`'s `saveGithubAppFromManifest`, which deletes any
 * previous row first — there is never more than one) and updated in place
 * as `installationId` changes.
 *
 * `installationId` stays null until the owner completes the "Install App"
 * step (or after GitHub reports the installation deleted) — the credential
 * provider (`server/src/services/repo-credentials.ts`'s
 * `GithubAppCredentialProvider`) treats a null/absent row as "not usable
 * yet" and falls back to the existing GitHub PAT path
 * (`settings.github_pat`), which remains configured independently and is
 * never replaced by this table.
 *
 * All four secret columns are ciphertext (`server/src/lib/crypto.ts`
 * envelope, AES-256-GCM under ENCRYPTION_KEY) — see db.md invariant 5.
 */
export const githubApps = sqliteTable('github_apps', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => randomHex(8)),
  appId: integer('app_id').notNull(),
  slug: text('slug').notNull(),
  htmlUrl: text('html_url').notNull(),
  clientId: text('client_id').notNull(),
  clientSecretEnc: text('client_secret_enc').notNull(),
  webhookSecretEnc: text('webhook_secret_enc').notNull(),
  pemEnc: text('pem_enc').notNull(),
  installationId: integer('installation_id'),
  createdAt: text('created_at')
    .notNull()
    .default(sql`(datetime('now'))`),
});
