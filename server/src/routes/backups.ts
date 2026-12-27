import { Hono, type Context } from 'hono';
import { requirePermission, requireUser } from '../middleware/permissions.js';
import { getUserById } from '../services/user-service.js';
import { z } from 'zod/v3';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { provisionBackupSchema } from '@fd/shared';
import type {
  BackupAlert,
  BackupInstanceStatus,
  BackupJobView,
  BackupRun,
  BackupServerStatus,
} from '@fd/shared';
import { zValidator } from '../lib/validator.js';
import { backupRuns, jobs, servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import {
  setSetting,
  setEncryptedSetting,
  getSetting,
  getDecryptedSetting,
  deleteSetting,
} from '../services/settings-service.js';
import { verifyPassword, generateApiKey, hashApiKey, verifyApiKey } from '../lib/crypto.js';
import { requestRestart } from '../lib/restart.js';
import { recordAudit, AUDIT_EVENTS } from '../services/audit-service.js';
import { recordAttempt } from '../services/login-attempt-service.js';
import { getClientIp } from '../middleware/ip-whitelist.js';
import { panelDbPath } from '../lib/db-path.js';
import { PENDING_RESTORE_KEY, LAST_RESTORE_FAILURE_KEY } from '../lib/restore-report.js';
import type { RestoreFailure } from '../lib/restore-report.js';
import { makePrivateKeyResolver } from '../services/ssh-key-service.js';
import { provisionBackupAgent } from '../services/backup-provision.js';
import {
  isServerBackupConfigured,
  getServerS3Creds,
  serverBackupInstances,
} from '../services/backup-provision.js';
import { buildAgentBucketPolicy, bucketPolicyCaveat } from '../services/bucket-policy.js';
import { enqueueBackup } from '../services/backup-orchestrator.js';
import {
  enqueueRestore,
  getActiveRestoreStage,
  listServerSnapshots,
  runRestoreDryRun,
} from '../services/backup-restore.js';
import {
  getOwnerPublicKey,
  sealAllPasswords,
  OWNER_PUBLIC_KEY_SETTING_KEY,
} from '../services/backup-seal.js';
import { restoreRuns } from '@fd/db';
import { checkBucket } from '../services/backup-bucket-checks.js';
import type { RestoreRun } from '@fd/shared';
import { runPrune } from '../services/backup-prune.js';
import { DEFAULT_RETENTION } from '../services/backup-retention.js';
import {
  evaluateBackupHealth,
  aggregateBackupHealthInput,
  BACKUP_HEALTH_TOKEN_SETTING_KEY,
} from '../services/backup-health.js';
import {
  DEADMAN_URL_SETTING_KEY,
  ALERT_WEBHOOK_URL_SETTING_KEY,
  pingDeadman,
  sendAlertWebhook,
} from '../services/backup-notify.js';
import type { WorkerRuntime } from '../queue/worker-bootstrap.js';
import {
  getBackupConfig,
  isBackupConfigured,
  testBackupConnection,
  createS3Backup,
  listS3Backups,
  restoreS3Backup,
  DEFAULT_S3_REGION,
  type BackupConfig,
} from '../services/s3-backup-service.js';

type Env = {
  Variables: {
    db: DbClient;
    sqlite: SqliteDatabase;
  };
};

const MASK = '••••••••';

// Column set shared by GET /runs and GET /servers/:id/status: everything a
// `backup_runs` row has EXCEPT `manifestJson` — the full platform-snapshot
// manifest (spec §10) can be large and neither of these routes' consumers
// (stage 6's "last backup N hours ago" indicator, stage 7's run list) ever
// need it. Keeps `BackupRun` (packages/shared/src/types/backup.ts) and what
// the API actually returns in lockstep.
const BACKUP_RUN_COLUMNS = {
  id: backupRuns.id,
  serverId: backupRuns.serverId,
  projectId: backupRuns.projectId,
  scope: backupRuns.scope,
  instance: backupRuns.instance,
  startedAt: backupRuns.startedAt,
  finishedAt: backupRuns.finishedAt,
  ok: backupRuns.ok,
  exitCode: backupRuns.exitCode,
  snapshotId: backupRuns.snapshotId,
  bytesAdded: backupRuns.bytesAdded,
  filesNew: backupRuns.filesNew,
  filesChanged: backupRuns.filesChanged,
  error: backupRuns.error,
  predeploy: backupRuns.predeploy,
  createdAt: backupRuns.createdAt,
};

// Exported for the default-region contract test (s3-backup-default-region.test.ts):
// it must stay in lockstep with DEFAULT_S3_REGION in the service. Lives at
// module scope (not inside createBackupsRouter) so that test's dynamic
// `import('../../routes/backups.js')` can reach it without constructing a router.
export const configSchema = z.object({
  endpoint: z.string().url(),
  region: z.string().min(1).default(DEFAULT_S3_REGION),
  bucket: z
    .string()
    .min(1)
    .regex(/^[a-z0-9][a-z0-9.-]*$/, 'Invalid bucket name'),
  // Secrets: omit or send the mask to keep the stored value unchanged.
  // `.trim()` for the same reason as provisionBackupSchema (BKP-F5): a key
  // pasted from a provider console routinely carries an invisible tail, and
  // here it would surface much later as an opaque SignatureDoesNotMatch.
  accessKey: z.string().trim().optional(),
  secretKey: z.string().trim().optional(),
  passphrase: z.string().min(16, 'Passphrase must be at least 16 characters').optional(),
  // Changing the off-site destination or its sealing key can exfiltrate the
  // next platform snapshot. A session cookie alone is not sufficient.
  password: z.string().min(1),
});

// Stage 6, task 3: deadman-ping URL + alert-webhook URL. Both are secrets
// (they commonly embed a bearer token in their path/query — a healthchecks.io
// ping URL, a Telegram/Slack webhook) so the same optional-string-or-MASK
// convention as `configSchema` above applies: omit the field to leave it
// unchanged, send the mask back unchanged, send `''` to clear it, or send a
// real `http(s)://` URL to set it. Not `z.string().url()` on its own — that
// would also have to accept the mask and the empty string, which is more
// awkward to express than a hand-rolled refine.
const urlOrMaskOrEmpty = (value: string): boolean =>
  value === '' || value === MASK || /^https?:\/\//.test(value);

const notifyConfigSchema = z.object({
  deadmanUrl: z
    .string()
    .refine(urlOrMaskOrEmpty, 'Must be empty, masked, or an http(s) URL')
    .optional(),
  webhookUrl: z
    .string()
    .refine(urlOrMaskOrEmpty, 'Must be empty, masked, or an http(s) URL')
    .optional(),
});

const runsQuerySchema = z.object({
  serverId: z.string().min(1).optional(),
  scope: z.enum(['platform', 'sites']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

// Stage 7b, task 5: granular restore. The shapes mirror assertValidTarget
// (backup-restore.ts) — the service re-validates as the last line of defence,
// this schema exists so a typo comes back as a 400 with a field name instead
// of a 500. Snapshot ids must start alphanumeric (argv flag smuggling).
const restoreDryRunSchema = z.object({
  snapshotId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'Invalid snapshot id'),
  projectSlug: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'Invalid project slug'),
  subpath: z.string().min(1).optional(),
  targetServerId: z.string().min(1).optional(),
});

const restoreRunSchema = restoreDryRunSchema.extend({
  // Re-authenticate: a restore overwrites live project data (same rule as
  // POST /restore and /servers/:id/provision).
  password: z.string().min(1),
});

const restoreRunsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/**
 * Пробная «тревога» для POST /alerts/test. Форма — как у настоящей
 * (BackupAlert), чтобы владелец увидел в своём канале ровно то, что придёт
 * в аварии; `serverId` назван так, что спутать с настоящим сервером нельзя.
 */
const TEST_ALERT: BackupAlert = {
  kind: 'metrics_absent',
  serverId: 'ПРОБНОЕ-СООБЩЕНИЕ',
  instance: 'sites',
};

const jobsActiveQuerySchema = z.object({
  serverId: z.string().min(1).optional(),
});

/**
 * Проекция строки `jobs` → BackupJobView: payload разворачивается в понятные
 * UI поля (слой у бэкапа, проект/снимок у восстановления), стадия работающего
 * restore подмешивается из in-memory реестра. Битый payload не роняет ответ —
 * джоба показывается без деталей.
 */
function backupJobView(row: typeof jobs.$inferSelect): BackupJobView {
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(row.payload) as Record<string, unknown>;
  } catch {
    payload = {};
  }
  const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  const isRestore = row.type === 'restore';
  return {
    id: row.id,
    type: row.type as 'backup' | 'restore',
    status: row.status,
    serverId: row.serverId,
    instance: !isRestore ? (str(payload.instance) as BackupJobView['instance']) : null,
    projectSlug: isRestore ? str(payload.projectSlug) : null,
    snapshotId: isRestore ? str(payload.snapshotId) : null,
    subpath: isRestore ? str(payload.subpath) : null,
    stage: isRestore && row.status === 'running' ? getActiveRestoreStage() : null,
    error: row.error,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

// Stage 8, task 3: the owner's sealed-box public key — 64 hex chars (raw
// X25519, see server/src/lib/sealed-box.ts) or '' to clear.
const ownerKeySchema = z.object({
  publicKey: z
    .string()
    .refine((v) => v === '' || /^[0-9a-f]{64}$/.test(v), 'Must be 64 lowercase hex chars or empty'),
});

/**
 * Needs `WorkerRuntime` (stage 4, task 5 — docs/superpowers/plans/
 * 2026-08-15-backups-stage4-orchestration.md): `POST /servers/:id/run`
 * enqueues a `backup` job and wakes the worker, the same pattern
 * `createDeploysRouter` uses for `POST /:id/deploy` (server/src/routes/deploys.ts).
 */
/**
 * Step-up re-authentication for the three destructive backup routes (restore
 * the panel database, hand S3 credentials to a target server, restore into a
 * live tree). Checks the CALLER's own password, not a panel-wide one.
 *
 * These are also rate-limited in `server/src/index.ts` at 5/min: with a stolen
 * session cookie the re-auth gate is itself the password-guessing surface
 * (AUDIT Zone A LOW).
 */
async function reauth(c: Context<Env>, password: string): Promise<boolean> {
  const db = c.get('db');
  const current = requireUser(c);
  const user = getUserById(db, current.id);
  if (!user) return false;
  const ok = await verifyPassword(password, user.passwordHash);
  if (!ok) {
    recordAudit(db, {
      event: AUDIT_EVENTS.loginFailed,
      userId: current.id,
      username: current.username,
      ip: getClientIp(c),
      details: { reason: 'step_up_failed', path: c.req.path },
    });
    // F6: a failed step-up guess is the same password oracle as a failed
    // POST /api/auth/login — it must accrue toward the same persistent
    // per-account lockout (login-attempt-service.ts), not just the audit
    // log. Without this, a stolen session cookie let an attacker grind the
    // account's password through this gate forever, never tripping the
    // lockout that /login itself is subject to.
    recordAttempt(db, false, {
      account: current.username,
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent') ?? null,
      stage: 'password',
    });
  }
  return ok;
}

export function createBackupsRouter(runtime: WorkerRuntime) {
  const app = new Hono<Env>();

  // GET / — backup config (secrets masked) + whether it's fully set up
  app.get('/config', requirePermission('view'), (c) => {
    const db = c.get('db');
    return c.json({
      success: true,
      data: {
        endpoint: getSetting(db, 'backup_s3_endpoint') ?? '',
        region: getSetting(db, 'backup_s3_region') ?? DEFAULT_S3_REGION,
        bucket: getSetting(db, 'backup_s3_bucket') ?? '',
        accessKey: getSetting(db, 'backup_s3_access_key') ? MASK : '',
        secretKey: getSetting(db, 'backup_s3_secret_key') ? MASK : '',
        passphrase: getSetting(db, 'backup_passphrase') ? MASK : '',
        configured: isBackupConfigured(db),
      },
    });
  });

  // PUT /config — save config (plaintext for non-secrets, encrypted for secrets)
  app.put(
    '/config',
    requirePermission('manage_servers'),
    // The next platform snapshot contains users, audit history and the key
    // that decrypts fleet credentials. Redirecting it is an owner boundary,
    // not ordinary server administration.
    requirePermission('manage_users'),
    zValidator('json', configSchema),
    async (c) => {
      const db = c.get('db');
      const d = c.req.valid('json');

      if (!(await reauth(c, d.password))) {
        return c.json(
          { success: false, error: { code: 'UNAUTHORIZED', message: 'Incorrect password' } },
          401,
        );
      }

      setSetting(db, 'backup_s3_endpoint', d.endpoint);
      setSetting(db, 'backup_s3_region', d.region);
      setSetting(db, 'backup_s3_bucket', d.bucket);
      if (d.accessKey && d.accessKey !== MASK)
        setEncryptedSetting(db, 'backup_s3_access_key', d.accessKey);
      if (d.secretKey && d.secretKey !== MASK)
        setEncryptedSetting(db, 'backup_s3_secret_key', d.secretKey);
      if (d.passphrase && d.passphrase !== MASK)
        setEncryptedSetting(db, 'backup_passphrase', d.passphrase);

      return c.json({ success: true, data: { configured: isBackupConfigured(db) } });
    },
  );

  // POST /config/test — verify credentials + bucket without writing
  app.post('/config/test', requirePermission('manage_servers'), async (c) => {
    const db = c.get('db');
    const cfg = getBackupConfig(db);
    if (!cfg) {
      return c.json(
        {
          success: false,
          error: { code: 'BAD_REQUEST', message: 'Backup is not fully configured' },
        },
        400,
      );
    }
    try {
      await testBackupConnection(cfg as BackupConfig);
      return c.json({ success: true, data: { ok: true } });
    } catch (err) {
      return c.json({
        success: true,
        data: { ok: false, error: err instanceof Error ? err.message : String(err) },
      });
    }
  });

  // GET / — list uploaded backups
  app.get('/', requirePermission('view'), async (c) => {
    const db = c.get('db');
    if (!isBackupConfigured(db)) return c.json({ success: true, data: [] });
    try {
      return c.json({ success: true, data: await listS3Backups(db) });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'List failed';
      return c.json({ success: false, error: { code: 'INTERNAL_ERROR', message } }, 500);
    }
  });

  // POST / — make a backup now
  app.post('/', requirePermission('manage_servers'), async (c) => {
    const db = c.get('db');
    const sqlite = c.get('sqlite');
    try {
      const info = await createS3Backup(db, sqlite);
      return c.json({ success: true, data: info }, 201);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Backup failed';
      return c.json({ success: false, error: { code: 'INTERNAL_ERROR', message } }, 500);
    }
  });

  const restoreSchema = z.object({
    key: z.string().min(1),
    // Re-authenticate: restore overwrites the whole panel, so we require the
    // current admin password even inside an authenticated session (AUDIT T2.4).
    password: z.string().min(1),
  });

  // POST /restore — stage a decrypted backup, then restart to apply it
  app.post(
    '/restore',
    requirePermission('manage_servers'),
    // A whole-panel restore replaces users, roles and the audit trail. Only
    // the owner (the sole role with manage_users) may cross that boundary.
    requirePermission('manage_users'),
    zValidator('json', restoreSchema),
    async (c) => {
      const db = c.get('db');
      const sqlite = c.get('sqlite');
      const dbPath = panelDbPath();
      const { key, password } = c.req.valid('json');

      // Step-up re-auth against the CALLER's own password (task П4). It used to
      // read `settings.admin_password_hash` — with accounts, that is the OWNER's
      // hash, so an admin re-authenticating here would have to type someone
      // else's password, and proving you know the owner's password is not what
      // this gate is asking.
      if (!(await reauth(c, password))) {
        return c.json(
          { success: false, error: { code: 'UNAUTHORIZED', message: 'Incorrect password' } },
          401,
        );
      }

      try {
        await restoreS3Backup(db, dbPath, key);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Restore failed';
        const code = /Invalid backup key/.test(message) ? 400 : 500;
        return c.json({ success: false, error: { code: 'RESTORE_ERROR', message } }, code);
      }

      // Leave the snapshot key in THIS database — the one about to be displaced,
      // and therefore the one a rollback brings back. It is the only way the boot
      // that fails can say which snapshot it failed on; the restored database
      // knows nothing about this request.
      try {
        setSetting(db, PENDING_RESTORE_KEY, key);
      } catch (err) {
        console.error('[restore] could not record the pending restore key:', err);
      }

      // Fold the WAL back into data.db before asking the process to die. The
      // restart leaves with code 42 WITHOUT closing the handle (in-flight
      // requests), so whatever is still in data.db-wal at that moment has to be
      // carried across the swap by applyStagedRestore. That works, but the fewer
      // frames are in flight the smaller every crash window around the swap becomes.
      //
      // Best effort on purpose: a checkpoint that fails must not turn an already
      // staged restore into a 500 the operator would read as "nothing happened".
      try {
        sqlite.pragma('wal_checkpoint(TRUNCATE)');
      } catch (err) {
        console.error('[restore] pre-restart checkpoint failed (restore still staged):', err);
      }

      // The restored DB is staged next to the live file; the next boot swaps it in
      // before opening any handle. Restart to apply.
      requestRestart();
      return c.json({
        success: true,
        data: { restored: true, message: 'Server will restart to apply the restored database' },
      });
    },
  );

  // GET /restore/status — the read side of `recordRestoreFailure` (stage 7,
  // task 2 — docs/superpowers/plans/2026-08-16-backups-stage7-ui.md). A
  // restore that rolled back is otherwise invisible to whoever pressed the
  // button (lib/restore-report.ts's module doc tells the full story); this is
  // where the SPA's banner reads it. Corrupt JSON reads as null rather than
  // 500: the banner is a courtesy, not a critical path, and a poisoned
  // settings row must not take the page down with it.
  app.get('/restore/status', requirePermission('view'), (c) => {
    const db = c.get('db');
    const raw = getSetting(db, LAST_RESTORE_FAILURE_KEY);
    let lastFailure: RestoreFailure | null = null;
    if (raw) {
      try {
        lastFailure = JSON.parse(raw) as RestoreFailure;
      } catch {
        lastFailure = null;
      }
    }
    return c.json({ success: true, data: { lastFailure } });
  });

  // POST /restore/status/dismiss — the banner is dismissable, otherwise a
  // once-failed restore would haunt the page forever. Idempotent: dismissing
  // nothing is still a success.
  app.post('/restore/status/dismiss', requirePermission('manage_servers'), (c) => {
    const db = c.get('db');
    deleteSetting(db, LAST_RESTORE_FAILURE_KEY);
    return c.json({ success: true, data: { dismissed: true } });
  });

  // POST /servers/:id/provision — push restic/S3 config + enable the timer on
  // one server (stage 3 of docs/superpowers/specs/2026-08-14-backups-design.md).
  // Re-authenticates with the admin password like /restore: this route hands a
  // live S3 secret key to a target server over SSH, so an already-authenticated
  // session is not enough on its own (same reasoning as restore's re-auth).
  app.post(
    '/servers/:id/provision',
    requirePermission('manage_servers'),
    zValidator('json', provisionBackupSchema),
    async (c) => {
      const db = c.get('db');
      const serverId = c.req.param('id');
      const { password, ...s3 } = c.req.valid('json');

      // Step-up re-auth against the CALLER's own password (task П4). It used to
      // read `settings.admin_password_hash` — with accounts, that is the OWNER's
      // hash, so an admin re-authenticating here would have to type someone
      // else's password, and proving you know the owner's password is not what
      // this gate is asking.
      if (!(await reauth(c, password))) {
        return c.json(
          { success: false, error: { code: 'UNAUTHORIZED', message: 'Incorrect password' } },
          401,
        );
      }

      try {
        const result = await provisionBackupAgent(db, serverId, makePrivateKeyResolver(db), s3);
        return c.json({ success: true, data: result });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Provisioning failed';
        // Narrow on purpose: only the "no such server row" failure is a 404.
        // provisionBackupAgent throws exactly `Server ${serverId} not found` for
        // that case (server/src/services/backup-provision.ts); a broader /not
        // found/i would also catch e.g. a systemctl error whose own text happens
        // to contain "not found" (unit file not found, binary not found) and
        // mislabel a real provisioning failure as "server doesn't exist".
        const code = /^Server .+ not found$/.test(message) ? 404 : 500;
        return c.json({ success: false, error: { code: 'PROVISION_ERROR', message } }, code);
      }
    },
  );

  // GET /runs?serverId=&scope=&limit= — recent backup_runs rows, most recent
  // first (stage 4, task 5). Feeds stage 7's run history UI. No re-auth: this
  // is read-only telemetry (run outcomes, byte counts), not a secret.
  app.get('/runs', requirePermission('view'), zValidator('query', runsQuerySchema), (c) => {
    const db = c.get('db');
    const { serverId, scope, limit } = c.req.valid('query');

    const conditions = [
      serverId ? eq(backupRuns.serverId, serverId) : undefined,
      scope ? eq(backupRuns.scope, scope) : undefined,
    ].filter((cond): cond is NonNullable<typeof cond> => cond !== undefined);

    const rows: BackupRun[] = db
      .select(BACKUP_RUN_COLUMNS)
      .from(backupRuns)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(backupRuns.startedAt))
      .limit(limit)
      .all();

    return c.json({ success: true, data: rows });
  });

  // GET /servers/:id/status — per-instance summary: last run, last SUCCESSFUL
  // run, and its age. Feeds stage 6's "last backup N hours ago" indicator.
  //
  // Сколько «инстансов» у сервера, решает `serverBackupInstances`
  // (backup-provision.ts), и для ЛОКАЛЬНОГО их ДВА: `platform` И `sites`
  // (BKP-F2). Здесь читается каждый инстанс, реально присутствующий в
  // `backup_runs` этого сервера, плюс ожидаемые, если бэкап настроен, но ещё
  // ни разу не прогонялся, — а не захардкоженный один. Поэтому будущий
  // per-project инстанс по запросу (зарезервированное применение колонки
  // `projectId` — см. шапку backup-runs.ts) появится здесь без правки роута.
  //
  // Прежний комментарий тут утверждал обратное («server.isLocal picks exactly
  // one of platform/sites») — след одноинстансного правила, отменённого
  // BKP-F2; §6.17 его убрал, потому что док, который врёт коду, дороже
  // отсутствующего.
  app.get('/servers/:id/status', requirePermission('view'), (c) => {
    const db = c.get('db');
    const serverId = c.req.param('id');

    const server = db.select().from(servers).where(eq(servers.id, serverId)).get();
    if (!server) {
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Server not found' } },
        404,
      );
    }

    const configured = isServerBackupConfigured(db, serverId);
    // Every instance this server runs — BOTH on the panel's own host
    // (BKP-F2), so the UI shows the sites layer too, not just the platform.
    const expectedInstances = serverBackupInstances(server);

    // Ordered desc by startedAt: filtering this down to one instance below
    // preserves that order, so the first match per instance is its most
    // recent run without a second query.
    const rows: BackupRun[] = db
      .select(BACKUP_RUN_COLUMNS)
      .from(backupRuns)
      .where(eq(backupRuns.serverId, serverId))
      .orderBy(desc(backupRuns.startedAt))
      .all();

    const instanceNames = new Set(rows.map((r) => r.instance));
    if (configured) for (const i of expectedInstances) instanceNames.add(i);

    const now = Date.now();
    const instances: BackupInstanceStatus[] = [...instanceNames].sort().map((instance) => {
      const instanceRuns = rows.filter((r) => r.instance === instance);
      const lastRun = instanceRuns[0] ?? null;
      const lastSuccess = instanceRuns.find((r) => r.ok) ?? null;
      const ageSeconds = lastSuccess
        ? Math.max(
            0,
            Math.round(
              (now - new Date(lastSuccess.finishedAt ?? lastSuccess.startedAt).getTime()) / 1000,
            ),
          )
        : null;
      return { instance, lastRun, lastSuccess, ageSeconds };
    });

    const data: BackupServerStatus = { serverId, configured, instances };
    return c.json({ success: true, data });
  });

  // POST /servers/:id/run — on-demand backup ("сделать бэкап сейчас", stage
  // 7's button). No re-auth: unlike /provision or /restore this reveals no
  // secret to anyone — it only enqueues a job that runs the ALREADY-configured
  // agent, so the normal authenticated session is enough.
  app.post('/servers/:id/run', requirePermission('manage_servers'), (c) => {
    const db = c.get('db');
    const serverId = c.req.param('id');

    const server = db.select().from(servers).where(eq(servers.id, serverId)).get();
    if (!server) {
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Server not found' } },
        404,
      );
    }

    if (!isServerBackupConfigured(db, serverId)) {
      return c.json(
        {
          success: false,
          error: { code: 'NOT_CONFIGURED', message: 'Backup is not configured for this server' },
        },
        400,
      );
    }

    // Runs the WHOLE server: on the panel's host that means the platform
    // layer and the sites layer, queued as two jobs the queue serializes.
    const queued = serverBackupInstances(server).map((instance) => ({
      instance,
      ...enqueueBackup(db, { serverId, instance }),
    }));
    runtime.controller.wake();

    const first = queued[0]!;
    return c.json(
      {
        success: true,
        data: {
          // Back-compat singulars: the first (primary) instance queued.
          jobId: first.jobId,
          coalesced: queued.every((q) => q.coalesced),
          instance: first.instance,
          queued,
        },
      },
      202,
    );
  });

  // GET /servers/:id/snapshots — the server's restic snapshots (panel-side
  // listing, same plumbing as prune/drill), badged with backup_runs.predeploy.
  app.get('/servers/:id/snapshots', requirePermission('view'), async (c) => {
    const db = c.get('db');
    const serverId = c.req.param('id');
    const server = db.select().from(servers).where(eq(servers.id, serverId)).get();
    if (!server) {
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Server not found' } },
        404,
      );
    }
    try {
      const snapshots = await listServerSnapshots({ db }, serverId);
      return c.json({ success: true, data: snapshots });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Snapshot listing failed';
      return c.json({ success: false, error: { code: 'SNAPSHOTS_ERROR', message } }, 500);
    }
  });

  // POST /servers/:id/restore/dry-run — what a restore WOULD write. Read-only
  // (restic ls + a find on the target), so no re-auth — mirrors GET routes.
  app.post(
    '/servers/:id/restore/dry-run',
    requirePermission('manage_servers'),
    zValidator('json', restoreDryRunSchema),
    async (c) => {
      const db = c.get('db');
      const sourceServerId = c.req.param('id');
      const body = c.req.valid('json');
      const server = db.select().from(servers).where(eq(servers.id, sourceServerId)).get();
      if (!server) {
        return c.json(
          { success: false, error: { code: 'NOT_FOUND', message: 'Server not found' } },
          404,
        );
      }
      try {
        const plan = await runRestoreDryRun(
          { db, resolvePrivateKey: makePrivateKeyResolver(db) },
          {
            sourceServerId,
            targetServerId: body.targetServerId ?? sourceServerId,
            projectSlug: body.projectSlug,
            subpath: body.subpath,
            snapshotId: body.snapshotId,
          },
        );
        return c.json({ success: true, data: plan });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Dry-run failed';
        return c.json({ success: false, error: { code: 'DRY_RUN_ERROR', message } }, 500);
      }
    },
  );

  // POST /servers/:id/restore — enqueue the actual restore as a `restore`
  // job (serialized with deploys of the TARGET server by the queue itself).
  app.post(
    '/servers/:id/restore',
    requirePermission('manage_servers'),
    zValidator('json', restoreRunSchema),
    async (c) => {
      const db = c.get('db');
      const sourceServerId = c.req.param('id');
      const { password, ...body } = c.req.valid('json');

      // Step-up re-auth against the CALLER's own password (task П4). It used to
      // read `settings.admin_password_hash` — with accounts, that is the OWNER's
      // hash, so an admin re-authenticating here would have to type someone
      // else's password, and proving you know the owner's password is not what
      // this gate is asking.
      if (!(await reauth(c, password))) {
        return c.json(
          { success: false, error: { code: 'UNAUTHORIZED', message: 'Incorrect password' } },
          401,
        );
      }

      const server = db.select().from(servers).where(eq(servers.id, sourceServerId)).get();
      if (!server) {
        return c.json(
          { success: false, error: { code: 'NOT_FOUND', message: 'Server not found' } },
          404,
        );
      }
      const targetServerId = body.targetServerId ?? sourceServerId;
      const targetServer = db.select().from(servers).where(eq(servers.id, targetServerId)).get();
      if (!targetServer) {
        return c.json(
          { success: false, error: { code: 'NOT_FOUND', message: 'Target server not found' } },
          404,
        );
      }

      const { jobId } = enqueueRestore(db, {
        sourceServerId,
        targetServerId,
        projectSlug: body.projectSlug,
        subpath: body.subpath,
        snapshotId: body.snapshotId,
      });
      runtime.controller.wake();
      return c.json({ success: true, data: { jobId } }, 202);
    },
  );

  // GET /restore/runs — restore history, newest first.
  app.get(
    '/restore/runs',
    requirePermission('view'),
    zValidator('query', restoreRunsQuerySchema),
    (c) => {
      const db = c.get('db');
      const { limit } = c.req.valid('query');
      const rows: RestoreRun[] = db
        .select()
        .from(restoreRuns)
        .orderBy(desc(restoreRuns.startedAt))
        .limit(limit)
        .all();
      return c.json({ success: true, data: rows });
    },
  );

  // --- Наблюдение за джобами бэкапов/восстановлений (BackupJobView) ---
  //
  // Появилось по итогам живого BKP-16: и backup_runs, и restore_runs пишутся
  // одной вставкой В КОНЦЕ прогона, так что между «поставлено в очередь» и
  // финальной строкой UI было нечего показать — владелец узнавал о провале
  // restore только из журнала systemd. Здесь наружу выдаётся проекция
  // `jobs` ТОЛЬКО для type backup|restore (у деплоев своя точка наблюдения —
  // строка deployments); стадия работающего restore — из in-memory реестра
  // backup-restore.ts (воркер живёт в процессе панели, single-flight).

  // GET /jobs/active?serverId= — queued/running джобы, старые первыми.
  // Регистрируется ДО /jobs/:id — у Hono маршруты матчатся по порядку.
  app.get(
    '/jobs/active',
    requirePermission('view'),
    zValidator('query', jobsActiveQuerySchema),
    (c) => {
      const db = c.get('db');
      const { serverId } = c.req.valid('query');
      const conditions = [
        inArray(jobs.type, ['backup', 'restore']),
        inArray(jobs.status, ['queued', 'running']),
      ];
      if (serverId) conditions.push(eq(jobs.serverId, serverId));
      const rows = db
        .select()
        .from(jobs)
        .where(and(...conditions))
        .orderBy(jobs.createdAt)
        .all();
      return c.json({ success: true, data: rows.map(backupJobView) });
    },
  );

  // GET /jobs/:id — одна джоба в любом статусе: UI дожидается терминального
  // исхода по jobId из 202-ответов run/restore.
  app.get('/jobs/:id', requirePermission('view'), (c) => {
    const db = c.get('db');
    const row = db
      .select()
      .from(jobs)
      .where(eq(jobs.id, c.req.param('id')))
      .get();
    if (!row || (row.type !== 'backup' && row.type !== 'restore')) {
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Джоба не найдена' } },
        404,
      );
    }
    return c.json({ success: true, data: backupJobView(row) });
  });

  // GET /policy — the current GFS retention policy (stage 5 task 3, spec §7):
  // keep-daily/monthly/yearly + the predeploy grace period. A single source
  // of truth (backup-retention.ts's DEFAULT_RETENTION), just echoed here —
  // there is no per-server override yet, so this is the same answer for
  // every server. No auth beyond the normal session: this is policy, not a
  // secret.
  app.get('/policy', requirePermission('view'), (c) => {
    return c.json({ success: true, data: DEFAULT_RETENTION });
  });

  // POST /servers/:id/prune — run `restic forget --prune` for one server RIGHT
  // NOW (stage 5 task 3's "прогнать сейчас"), instead of waiting for the
  // weekly tick (backup-scheduler.ts's schedulePrune). Runs FROM THE PANEL
  // (backup-prune.ts's named decision, option B) — no SSH, no job queue, so
  // this awaits runPrune directly rather than enqueuing. Same "no re-auth"
  // reasoning as POST /servers/:id/run: nothing here reveals a secret to the
  // caller, it only triggers an already-configured process with credentials
  // already at rest in `settings`.
  app.post('/servers/:id/prune', requirePermission('manage_servers'), async (c) => {
    const db = c.get('db');
    const serverId = c.req.param('id');

    const server = db.select().from(servers).where(eq(servers.id, serverId)).get();
    if (!server) {
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Server not found' } },
        404,
      );
    }

    if (!isServerBackupConfigured(db, serverId)) {
      return c.json(
        {
          success: false,
          error: { code: 'NOT_CONFIGURED', message: 'Backup is not configured for this server' },
        },
        400,
      );
    }

    // По КАЖДОМУ слою сервера, не по «главному» (аудит слоёв 2026-08-17).
    // Здесь стояло «один репозиторий — одной метки достаточно» — то самое
    // допущение, что уже уничтожило снимок в BKP-F12: после фикса prune
    // смотрит только свой слой, и слой, для которого его не позвали, не
    // чистится никогда. Ручная кнопка обязана вести себя как планировщик.
    try {
      const results = [];
      for (const instance of serverBackupInstances(server)) {
        const result = await runPrune({ db }, { serverId, instance });
        results.push({ instance, ...result });
      }
      return c.json({ success: true, data: { results } });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Prune failed';
      return c.json({ success: false, error: { code: 'PRUNE_ERROR', message } }, 500);
    }
  });

  // GET /servers/:id/bucket-policy — the append-only policy for this
  // server's bucket, pre-filled (stage 9, task 1; spec §6.3). The owner
  // applies it by hand in the provider console — runbook 10.
  app.get('/servers/:id/bucket-policy', requirePermission('view'), (c) => {
    const db = c.get('db');
    const serverId = c.req.param('id');
    const creds = getServerS3Creds(db, serverId);
    if (!creds) {
      return c.json(
        {
          success: false,
          error: { code: 'NOT_CONFIGURED', message: 'Backup is not provisioned for this server' },
        },
        400,
      );
    }
    return c.json({
      success: true,
      data: {
        bucket: creds.bucket,
        policy: buildAgentBucketPolicy(creds.bucket),
        // Оговорка провайдера едет вместе с JSON, а не рядом в доке: тот, кто
        // дёргает этот эндпоинт, идёт вставлять политику прямо сейчас.
        caveat: bucketPolicyCaveat(creds.endpoint),
      },
    });
  });

  /**
   * GET /servers/:id/bucket-checks — ЧТО НА САМОМ ДЕЛЕ включено на бакете
   * этого сервера (§6.22 п.1).
   *
   * Object Lock GOVERNANCE на 25 дней владелец включил руками 2026-09-02,
   * и в коде его не было вовсе: «включено» проверялось памятью и строкой
   * runbook'а. Панель не включает его сама — почему именно, разобрано в
   * `backup-bucket-checks.ts`, — но обязана уметь сказать правду.
   *
   * Право `view`, как у соседнего `/bucket-policy`: оба только читают. Оба
   * запроса к провайдеру read-only.
   */
  app.get('/servers/:id/bucket-checks', requirePermission('view'), async (c) => {
    const db = c.get('db');
    const creds = getServerS3Creds(db, c.req.param('id'));
    if (!creds) {
      return c.json(
        {
          success: false,
          error: { code: 'NOT_CONFIGURED', message: 'Backup is not provisioned for this server' },
        },
        400,
      );
    }
    // checkBucket не бросает по построению: «не смогли спросить» — это
    // состояние пункта, а не отказ ручки.
    return c.json({ success: true, data: await checkBucket(creds) });
  });

  // GET /owner-key — the owner's sealed-box PUBLIC key (stage 8, task 3).
  // Not a secret, returned verbatim: the UI shows it for verification.
  /**
   * POST /config/reveal — показать секреты восстановления (PLT-F16).
   *
   * Продукт требует держать пароль-фразу бэкапа и `ENCRYPTION_KEY` в менеджере
   * паролей — и до этой правки давал ровно один шанс их записать: в момент
   * установки. Дальше оба поля показывали маску, по клику маска исчезала, и
   * узнать значение было НЕЛЬЗЯ НИКАК. Живой прогон 2026-09-03: владелец не
   * смог назвать ни одно из двух, и через это оказался непроходим PLT-13
   * («восстановиться, пользуясь только тем, что в менеджере паролей») — не по
   * нерасторопности, а структурно.
   *
   * Устроено как два существующих раскрытия (инвариант в
   * `docs/map/security.md`): явный запрос, подтверждение паролем, запись в
   * журнал. Отличие одно и оно в пользу осторожности — здесь `manage_settings`,
   * а не `manage_servers`, которым правится остальной конфиг бэкапов: этими
   * двумя значениями расшифровывается всё остальное.
   *
   * Почему показывать `ENCRYPTION_KEY` вообще допустимо: он и так лежит в
   * `/opt/frostdeploy/.env` на хосте, куда у владельца есть root, а панель уже
   * показывает по тому же правилу GitHub-PAT (доступ ко всем репозиториям) и
   * значения env-переменных. Ничего нового к правам сессии это не добавляет —
   * зато закрывает случай «сервер погиб, а ключа нет ни у кого».
   */
  app.post(
    '/config/reveal',
    requirePermission('manage_settings'),
    zValidator('json', z.object({ password: z.string().min(1) })),
    async (c) => {
      const db = c.get('db');
      const { password } = c.req.valid('json');

      if (!(await reauth(c, password))) {
        return c.json(
          { success: false, error: { code: 'UNAUTHORIZED', message: 'Incorrect password' } },
          401,
        );
      }

      const me = requireUser(c);
      recordAudit(db, {
        event: AUDIT_EVENTS.recoverySecretsRevealed,
        userId: me.id,
        username: me.username,
        ip: getClientIp(c),
        details: {},
      });

      // Пустая строка, а не отсутствие поля: интерфейсу надо отличать «секрета
      // нет» от «не спрашивали», и на этом различии стоит его подсказка.
      c.header('Cache-Control', 'no-store');
      return c.json({
        success: true,
        data: {
          passphrase: getDecryptedSetting(db, 'backup_passphrase') ?? '',
          encryptionKey: process.env.ENCRYPTION_KEY ?? '',
        },
      });
    },
  );

  app.get('/owner-key', requirePermission('view'), (c) => {
    const db = c.get('db');
    const publicKey = getOwnerPublicKey(db);
    return c.json({
      success: true,
      data: { publicKey: publicKey ?? '', configured: !!publicKey },
    });
  });

  // PUT /owner-key — set/replace the owner public key. Generated OFFLINE by
  // `fd-unseal --gen-key`; the panel never sees the private half. '' clears.
  app.put(
    '/owner-key',
    requirePermission('manage_servers'),
    zValidator('json', ownerKeySchema),
    (c) => {
      const db = c.get('db');
      const { publicKey } = c.req.valid('json');
      if (publicKey === '') deleteSetting(db, OWNER_PUBLIC_KEY_SETTING_KEY);
      else setSetting(db, OWNER_PUBLIC_KEY_SETTING_KEY, publicKey);
      return c.json({ success: true, data: { configured: publicKey !== '' } });
    },
  );

  // POST /seal-passwords — (re)upload sealed password copies into every
  // bucket (spec §8.1/§8.3). Per-target failures come back in the report,
  // they are not fatal.
  app.post('/seal-passwords', requirePermission('manage_servers'), async (c) => {
    const db = c.get('db');
    const report = await sealAllPasswords(db);
    return c.json({ success: true, data: report });
  });

  // GET /alerts/config — deadman URL + alert webhook URL, secrets masked
  // (stage 6 task 3, by the same convention `GET /config` above uses for the
  // S3 access/secret key). `configured` distinguishes "URL is set" from
  // "URL is empty", the way `GET /config`'s own `configured` flag does for
  // the S3 fields — a client never needs the plaintext to render the form,
  // only whether each is currently set.
  app.get('/alerts/config', requirePermission('view'), (c) => {
    const db = c.get('db');
    return c.json({
      success: true,
      data: {
        deadmanUrl: getSetting(db, DEADMAN_URL_SETTING_KEY) ? MASK : '',
        webhookUrl: getSetting(db, ALERT_WEBHOOK_URL_SETTING_KEY) ? MASK : '',
      },
    });
  });

  // PUT /alerts/config — set/clear the deadman URL and/or alert webhook URL.
  // Both stored via `setEncryptedSetting` (never plaintext-at-rest) — unlike
  // `BACKUP_HEALTH_TOKEN_SETTING_KEY` (a HASH the panel only ever needs to
  // COMPARE against), these are URLs the panel itself needs to actually call
  // (`pingDeadman`/`sendAlertWebhook`, backup-notify.ts), so they must be
  // recoverable, not just verifiable — the same reasoning `backup_passphrase`
  // already follows. Each field is independent: omitting one leaves it
  // untouched, so the owner can set only the one they're configuring right
  // now without re-submitting the other.
  app.put(
    '/alerts/config',
    requirePermission('manage_servers'),
    zValidator('json', notifyConfigSchema),
    (c) => {
      const db = c.get('db');
      const { deadmanUrl, webhookUrl } = c.req.valid('json');

      if (deadmanUrl !== undefined && deadmanUrl !== MASK) {
        if (deadmanUrl === '') deleteSetting(db, DEADMAN_URL_SETTING_KEY);
        else setEncryptedSetting(db, DEADMAN_URL_SETTING_KEY, deadmanUrl);
      }
      if (webhookUrl !== undefined && webhookUrl !== MASK) {
        if (webhookUrl === '') deleteSetting(db, ALERT_WEBHOOK_URL_SETTING_KEY);
        else setEncryptedSetting(db, ALERT_WEBHOOK_URL_SETTING_KEY, webhookUrl);
      }

      return c.json({
        success: true,
        data: {
          deadmanConfigured: !!getSetting(db, DEADMAN_URL_SETTING_KEY),
          webhookConfigured: !!getSetting(db, ALERT_WEBHOOK_URL_SETTING_KEY),
        },
      });
    },
  );

  // POST /alerts/test — послать в НАСТРОЕННЫЕ каналы пробное сообщение.
  //
  // Без этого настройка оповещений — акт веры: владелец вписывает URL и
  // узнаёт, работает ли он, только в момент настоящей аварии, когда уже
  // поздно. Живая проверка 2026-08-21 показала, что цепочка (шифрованная
  // настройка → расшифровка → исходящий HTTP) рабочая, но проверять её
  // приходилось руками через SSH — владельцу так нельзя.
  //
  // Шлём В ОБА канала сразу, если они настроены: дедман получает обычный
  // пинг (ровно то, что придёт при здоровье), вебхук — payload той же формы,
  // что и настоящая тревога, но с заведомо опознаваемым kind. НЕ трогает
  // дедуп-состояние планировщика: пробное сообщение не должно заглушить
  // настоящую тревогу, которая придёт следом.
  app.post('/alerts/test', requirePermission('manage_servers'), async (c) => {
    const db = c.get('db');
    const deadmanUrl = getDecryptedSetting(db, DEADMAN_URL_SETTING_KEY);
    const webhookUrl = getDecryptedSetting(db, ALERT_WEBHOOK_URL_SETTING_KEY);

    if (!deadmanUrl && !webhookUrl) {
      return c.json(
        {
          success: false,
          error: { code: 'NOT_CONFIGURED', message: 'Ни один канал оповещений не настроен' },
        },
        400,
      );
    }

    const deadman = deadmanUrl ? await pingDeadman(deadmanUrl) : null;
    const webhook = webhookUrl
      ? await sendAlertWebhook(webhookUrl, [TEST_ALERT], {
          dedupState: { lastSentSignature: null },
        })
      : null;

    return c.json({ success: true, data: { deadman, webhook } });
  });

  // POST /health-token — (re)generate the bearer token an external watchdog
  // authenticates GET /health with (stage 6 task 1, spec §12.3). Behind the
  // normal admin session like every other route in this file EXCEPT /health
  // itself: only /health needs to be reachable without one (an external
  // watchdog has no session cookie to send), and that route is carved out of
  // authMiddleware by exact path in server/src/middleware/auth.ts. Only the
  // hash is ever stored (settings-service's `setSetting`, plaintext-at-rest
  // being fine precisely BECAUSE it's a hash — same shape as
  // `projects.portalApiKeyHash`, see project-service.ts) — the plaintext is
  // returned exactly once, here, and cannot be recovered afterwards.
  // Regenerating silently invalidates whatever token was issued before.
  app.post('/health-token', requirePermission('manage_servers'), (c) => {
    const db = c.get('db');
    const token = generateApiKey();
    setSetting(db, BACKUP_HEALTH_TOKEN_SETTING_KEY, hashApiKey(token));
    return c.json({ success: true, data: { token } });
  });

  // GET /health — what an external watchdog polls (stage 6 task 1, spec
  // §12.3). Deliberately NOT behind the admin session: the whole point is
  // that a watchdog living OUTSIDE this host (spec §2.3 — a deadman/silence
  // detector must not depend on the thing it's watching) can reach it
  // without ever having logged in. Instead it carries its own bearer token
  // in a header, checked against the hash from POST /health-token:
  //   - `X-Backup-Health-Token: <token>`, or
  //   - `Authorization: Bearer <token>`
  // A header (not a query string) on purpose — query strings tend to end up
  // in reverse-proxy / access logs, headers don't by default.
  //
  // Two distinct failure shapes, both by design (see plan task 1):
  //   - 503 NOT_CONFIGURED: no token has ever been issued. Lets an operator
  //     (or the setup UI, stage 7) tell "nobody set this up yet" apart from
  //     "someone is guessing tokens" — 401 is reserved for the latter.
  //   - 401 UNAUTHORIZED: a token was issued and this request's token (or
  //     lack of one) doesn't match it.
  app.get('/health', (c) => {
    const db = c.get('db');
    const storedHash = getSetting(db, BACKUP_HEALTH_TOKEN_SETTING_KEY);
    if (!storedHash) {
      return c.json(
        {
          success: false,
          error: {
            code: 'NOT_CONFIGURED',
            message:
              'Backup health monitoring is not configured. POST /api/backups/health-token to issue a token first.',
          },
        },
        503,
      );
    }

    const headerToken = c.req.header('x-backup-health-token');
    const authHeader = c.req.header('authorization');
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    const token = headerToken ?? bearerToken;

    if (!token || !verifyApiKey(token, storedHash)) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Invalid health token' } },
        401,
      );
    }

    const now = new Date();
    const alerts = evaluateBackupHealth(aggregateBackupHealthInput(db, now));
    // Unwrapped on purpose (no success/data envelope): this is the literal
    // contract an external, non-FrostDeploy-aware watchdog polls (plan task
    // 1), matching the existing top-level GET /health in index.ts rather
    // than the internal API's {success,data} shape.
    return c.json({ ok: alerts.length === 0, alerts, generatedAt: now.toISOString() });
  });

  // GET /health/summary — the SAME verdict as GET /health, but for the SPA
  // (stage 7, task 2): behind the normal admin session (this path is NOT in
  // middleware/auth.ts's PUBLIC_PATHS exact-match set), no watchdog token,
  // and wrapped in the internal {success,data} envelope. Kept separate from
  // GET /health on purpose — that route's unwrapped shape and token auth are
  // the external watchdog's contract and must not bend to the UI's needs.
  app.get('/health/summary', requirePermission('view'), (c) => {
    const db = c.get('db');
    const now = new Date();
    const alerts = evaluateBackupHealth(aggregateBackupHealthInput(db, now));
    return c.json({
      success: true,
      data: { ok: alerts.length === 0, alerts, generatedAt: now.toISOString() },
    });
  });

  return app;
}

export default createBackupsRouter;
