import { sqliteTable, text, integer, index, primaryKey } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

/** One row = one client login = one FrostDeploy project. No multi-user MVP. */
export const portalClients = sqliteTable('portal_clients', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => randomHex(8)),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  /**
   * FrostDeploy panel base URL, e.g. https://panel.example.com
   *
   * rename-frozen: the three `frostdeploy_*` column names below are frozen. The
   * drizzle snapshots that describe this table are already generated and shipped,
   * so a rename is a schema change on live portal databases, not a text edit —
   * and the panel, which is deployed separately from the portal, addresses these
   * same names over the provisioning API (routes/admin.ts).
   */
  frostdeployBaseUrl: text('frostdeploy_base_url').notNull(),
  /** The project id inside that FrostDeploy panel */
  frostdeployProjectId: text('frostdeploy_project_id').notNull(),
  /** AES-256-GCM ciphertext (see src/lib/crypto.ts) of the FrostDeploy portal API key */
  frostdeployApiKeyEncrypted: text('frostdeploy_api_key_encrypted').notNull(),
  /** AES-256-GCM ciphertext of a fine-grained GitHub PAT scoped to repoOwner/repoName only */
  githubPatEncrypted: text('github_pat_encrypted').notNull(),
  repoOwner: text('repo_owner').notNull(),
  repoName: text('repo_name').notNull(),
  branch: text('branch').notNull().default('main'),
  /**
   * Подкаталог сайта внутри репозитория (монорепо: `frostdeploy.json` →
   * `rootDir` web-сервиса, у Les-Mubles это `website`). NULL — сайт живёт в
   * корне репо (astro-starter как отдельный репозиторий). Все пути в
   * content.schema.json — site-root-относительные; этот префикс добавляется
   * ровно на границе GitHub-вызовов (`withContentRoot` в
   * lib/github-content.ts), НЕ внутри контрактов схемы.
   */
  contentRoot: text('content_root'),
  /**
   * Origin of the client's LIVE site (e.g. https://obrazz-ai.ru). Used as the
   * edit-iframe src and as the ONLY accepted event.origin for overlay
   * postMessages — security-critical, never guessed from headers.
   */
  siteUrl: text('site_url').notNull(),
  /**
   * True while the client is still on a password someone else chose for them
   * (provisioning, or an owner-initiated reset). Set by both of those paths;
   * cleared only by the client's own POST /api/auth/password. While it is
   * true every /api/content/* route answers 403 PASSWORD_CHANGE_REQUIRED
   * (middleware/password-gate.ts), so the SPA has to run the change flow
   * before anything can be edited — the delivered password is never a
   * long-lived credential (it travels over WhatsApp/Telegram).
   */
  mustChangePassword: integer('must_change_password', { mode: 'boolean' }).notNull().default(false),
  /** AES-256-GCM ciphertext (lib/crypto.ts `encrypt`) of the base32 TOTP
   * secret. Present as soon as the client runs /totp/setup — being present is
   * NOT the same as being active, see `totpEnabled`. */
  totpSecret: text('totp_secret'),
  /** Only true after the client proved a live code (/totp/enable). Login
   * demands a code exactly while this is true. */
  totpEnabled: integer('totp_enabled', { mode: 'boolean' }).notNull().default(false),
  /** Last successfully consumed RFC 6238 counter. A code at this or an older
   * counter is rejected, so the ±1 skew window does not become a replay window. */
  totpLastCounter: integer('totp_last_counter'),
  createdAt: text('created_at')
    .notNull()
    .default(sql`(datetime('now'))`),
});

/**
 * Server-side session records. Replaces the previous self-contained HMAC
 * cookie, which could not be revoked at all: logout only dropped the cookie,
 * a password reset left every live session working for the rest of its 24h,
 * and the only working revocation was deleting the client (audit H-9).
 *
 * `id` is the SHA-256 (hex) of the opaque 32-byte token that lives in the
 * cookie — the token itself is never stored, so a leaked DB (audit H-1: the
 * panel's db was world-readable) does not hand out live sessions.
 *
 * All timestamps are explicit ISO-8601 UTC strings written by
 * services/session-service.ts, NOT `datetime('now')` defaults: SQLite's
 * `datetime()` renders `YYYY-MM-DD HH:MM:SS` with no zone marker, which
 * `Date.parse` interprets as LOCAL time — a session's absolute/idle deadline
 * must not silently shift by the host's UTC offset.
 */
export const portalSessions = sqliteTable(
  'portal_sessions',
  {
    /** sha256 hex of the cookie token. */
    id: text('id').primaryKey(),
    clientId: text('client_id')
      .notNull()
      .references(() => portalClients.id, { onDelete: 'cascade' }),
    createdAt: text('created_at').notNull(),
    /** Bumped (at most once a minute) on every authenticated request — the idle timeout reads this. */
    lastSeenAt: text('last_seen_at').notNull(),
    /** Absolute deadline; a session is dead past it no matter how active. */
    expiresAt: text('expires_at').notNull(),
    /** Non-null = explicitly revoked (password change, owner action). */
    revokedAt: text('revoked_at'),
    ip: text('ip').notNull().default(''),
    userAgent: text('user_agent').notNull().default(''),
  },
  (table) => [index('portal_sessions_client_id_idx').on(table.clientId)],
);

/**
 * Every login attempt, successful or not. Persistent on purpose: the previous
 * protection was an in-memory per-IP counter, which `systemctl restart` (or
 * simply rotating IPs) reset — so there was effectively no lockout at all
 * (audit MEDIUM, «сбрасывается рестартом»). Keyed by normalized email so the
 * lockout follows the ACCOUNT, not the network path.
 */
export const portalLoginAttempts = sqliteTable(
  'portal_login_attempts',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    /** Lowercased + trimmed — see login-attempt-service `normalizeEmail`. */
    email: text('email').notNull(),
    ip: text('ip').notNull().default(''),
    /** ISO-8601 UTC, same reasoning as portal_sessions. */
    ts: text('ts').notNull(),
    ok: integer('ok', { mode: 'boolean' }).notNull(),
  },
  (table) => [index('portal_login_attempts_email_ts_idx').on(table.email, table.ts)],
);

/**
 * Unpublished edits, one row per (client, collection). Cleared on publish.
 * Not versioned/history — this is a scratch buffer, git is the history.
 */
export const portalDrafts = sqliteTable(
  'portal_drafts',
  {
    clientId: text('client_id')
      .notNull()
      .references(() => portalClients.id, { onDelete: 'cascade' }),
    collection: text('collection').notNull(),
    /** JSON-stringified array (kind=array) or object (kind=singleton) */
    valueJson: text('value_json').notNull(),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [primaryKey({ columns: [table.clientId, table.collection] })],
);
