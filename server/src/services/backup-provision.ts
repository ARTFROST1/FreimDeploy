import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import { getExecutor, type PrivateKeyResolver } from '../lib/executor/index.js';
import { getDecryptedSetting, getSetting, setEncryptedSetting } from './settings-service.js';
import { serverPgDatabaseSlugs } from './database-service.js';

/**
 * Provisioning the backup agent onto one server: write its restic/S3
 * configuration through the validating root helper, then enable+start its
 * timer. This is the panel-side half of stage 3 (docs/superpowers/plans/
 * 2026-08-15-backups-stage3-agent.md); the agent itself (`scripts/fd-backup`)
 * and the helper it trusts (`scripts/fd-backup-config`) already exist
 * (stage-3 tasks 1–2) and are NOT re-validated here — this module only has to
 * send them something they will accept.
 */

export type BackupInstance = 'platform' | 'sites';

/**
 * Which agent instances one server runs (spec §5's diagram, restored here
 * after BKP-F2 — docs/testing/backups/SESSION.md).
 *
 * The panel's OWN host is the normal deployment for this product: the panel
 * and the client sites live on the same machine, and additional servers hold
 * only sites. That host therefore needs BOTH layers backed up:
 *
 *   - `platform` — data.db, portal.db + portal.env, /opt/frostdeploy/.env,
 *     mTLS, portal uploads (via the bundled fd-snapshot);
 *   - `sites`    — /srv/frostdeploy/<project>/shared (site databases through
 *     VACUUM INTO, their .env files), Caddy's certificates and autosave,
 *     /etc/frostdeploy.
 *
 * The earlier code picked ONE instance per server (`isLocal ? 'platform' :
 * 'sites'`), so on exactly that main configuration the sites layer was never
 * backed up at all — a green backup report over missing client data. Both
 * instances share one repository (one bucket per server); restic tags them
 * `instance:platform` / `instance:sites`, and the agent takes a per-instance
 * flock, so the two runs never collide.
 */
export function serverBackupInstances(server: { isLocal: boolean }): BackupInstance[] {
  return server.isLocal ? ['platform', 'sites'] : ['sites'];
}

/**
 * The single label to use where ONE instance must stand for the server:
 * `restore_drills.target` bookkeeping (backup-drill.ts, and the matching
 * lookup in backup-health.ts's aggregate) and prune, which acts on the whole
 * repository rather than on one instance's snapshots. Deliberately the same
 * value the old one-instance-per-server rule produced, so those conventions
 * — and the rows already written under them — stay stable.
 */
export function primaryBackupInstance(server: { isLocal: boolean }): BackupInstance {
  return server.isLocal ? 'platform' : 'sites';
}

export interface S3ProvisionCreds {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
}

export interface ProvisionResult {
  /** Every instance provisioned by this call, in the order they were set up. */
  instances: BackupInstance[];
}

function helperPath(): string {
  // Overridable only for tests; sudoers pins the real path (see
  // scripts/harden-host.sh section 8c).
  return process.env.FD_BACKUP_CONFIG_HELPER || '/usr/local/lib/frostdeploy/fd-backup-config';
}

function systemctlHelper(): string {
  return process.env.FD_SYSTEMCTL_HELPER || '/usr/local/lib/frostdeploy/fd-systemctl';
}

/**
 * The sites root fd-backup-config will accept and fd-backup itself defaults
 * to. Stage 2 hardcoded this on BOTH sides (scripts/fd-backup-config's
 * DEFAULT_SITES_ROOT, scripts/fd-backup's `conf SITES_ROOT /srv/frostdeploy`
 * fallback) — a server can in principle be deployed with a different
 * `--base-dir` (persisted only in /etc/frostdeploy/base-dirs on the HOST,
 * see scripts/harden-host.sh), but `servers` has no column recording it (see
 * packages/db/src/schema/servers.ts) and the panel's own `FD_BASE_DIR` env
 * var (used by project-service.ts to compute a NEW project's baseDir) is a
 * global assumption about the fleet, not a verified per-server fact.
 *
 * KNOWN LIMITATION (documented in docs/map/security.md and the stage-3
 * plan): until `servers` gains a real base-dir column, every server is
 * provisioned with this fixed default. A server whose real base dir differs
 * will have its SITES_ROOT sent as this default, which fd-backup-config
 * would then reject only if it disagreed with ITS OWN default — i.e. this
 * never actually breaks provisioning, it just means a custom base dir is
 * silently backed up from the wrong root. Fail-closed only kicks in if this
 * constant is ever changed to something outside /srv/frostdeploy without a
 * matching change on the agent side.
 */
export const DEFAULT_SITES_ROOT = '/srv/frostdeploy';

/** Where the per-server repository password is encrypted in `settings`. */
export function repoPasswordSettingKey(serverId: string): string {
  return `backup_repo_password_${serverId}`;
}

/**
 * Where the per-server S3 credentials (the full ones this route receives on
 * every `/servers/:id/provision` call — endpoint/region/bucket/accessKey/
 * secretKey) are encrypted in `settings`, as one JSON blob.
 *
 * Added for stage 5 task 2 (docs/superpowers/plans/
 * 2026-08-15-backups-stage5-retention.md), and it closes a real gap that
 * plan's named decision flagged explicitly: before this, `provisionBackupAgent`
 * used the S3 creds ONLY to build the config text pushed over SSH — nothing
 * durable remembered them. That was fine while the panel never needed to talk
 * to a server's bucket itself, but stage 5's `forget --prune` runs FROM THE
 * PANEL, unattended, once a week (backup-prune.ts) — it has no SSH session and
 * no request body to read creds from at that moment, only whatever `settings`
 * holds. Reusing the provision-time creds (which are already full/delete-
 * capable — see the stage-5 plan's named decision writeup) is the only way a
 * weekly panel-side prune can run without a human re-entering them every time.
 *
 * Deliberately NOT idempotent-on-first-write like `repoPasswordSettingKey`:
 * unlike the repository password, rotating an access key does not break
 * anything already written to the repository, so every provisioning call
 * (first time or a re-provision) overwrites this with whatever it was just
 * given — the existing `provisionBackupAgent` test already asserts the config
 * text sent to the AGENT reflects a rotated key on a second call; this mirrors
 * that for the panel's own copy.
 */
export function s3CredsSettingKey(serverId: string): string {
  return `backup_s3_creds_${serverId}`;
}

function persistServerS3Creds(db: DbClient, serverId: string, s3: S3ProvisionCreds): void {
  setEncryptedSetting(db, s3CredsSettingKey(serverId), JSON.stringify(s3));
}

/**
 * Read back the S3 creds stored by `persistServerS3Creds`, or `null` when the
 * server was never provisioned under this feature (an install from before
 * stage 5, or a server whose provisioning never completed). Malformed JSON
 * (should not happen — nothing but `persistServerS3Creds` ever writes this
 * key — but a corrupt row is not impossible) is treated the same as "missing"
 * rather than thrown: `backup-prune.ts`'s caller already has a well-defined
 * "not configured, skip this server, try again next window" path for exactly
 * this shape of failure.
 */
export function getServerS3Creds(db: DbClient, serverId: string): S3ProvisionCreds | null {
  const raw = getDecryptedSetting(db, s3CredsSettingKey(serverId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<S3ProvisionCreds>;
    if (
      !parsed.endpoint ||
      !parsed.region ||
      !parsed.bucket ||
      !parsed.accessKey ||
      !parsed.secretKey
    ) {
      return null;
    }
    return parsed as S3ProvisionCreds;
  } catch {
    return null;
  }
}

/**
 * The restic repository URL for one bucket: `s3:<endpoint>/<bucket>/repo`
 * (spec §6.1 — the `repo/` prefix keeps `meta/` out of `restic check`'s
 * view). Single source of truth shared by `buildBackupConfigText` (what gets
 * pushed to the AGENT over SSH) and `backup-prune.ts` (what the PANEL itself
 * connects to) — both must compute the exact same repository location or a
 * panel-side prune would silently point at the wrong (or a nonexistent)
 * repository.
 */
export function resticRepositoryUrl(endpoint: string, bucket: string): string {
  return `s3:${endpoint.replace(/\/+$/, '')}/${bucket}/repo`;
}

/**
 * "Configured" = this server has been through provisionBackupAgent at least
 * once: the repository password it generates is the one durable signal that
 * a fd-backup-config push has succeeded for this server. There is no
 * separate `servers.backup_configured` flag — reusing this existing settings
 * row avoids adding one for a signal that already exists.
 *
 * Lives here (not in backup-scheduler.ts, its original home) so both
 * backup-scheduler.ts and backup-deploy-lock.ts (stage-4 task 4's predeploy
 * snapshot, which needs the same "is this server backed up at all" check
 * before touching SSH) can import it without backup-orchestrator.ts having to
 * import backup-scheduler.ts back — that would be a cycle, since
 * backup-scheduler.ts already imports enqueueBackup from
 * backup-orchestrator.ts.
 */
export function isServerBackupConfigured(db: DbClient, serverId: string): boolean {
  return getSetting(db, repoPasswordSettingKey(serverId)) !== null;
}

/**
 * The `[conf]` section of the `sites` instance — the ONE place its contents are
 * decided, because two different callers now write that file: a full
 * provisioning (`buildBackupConfigText`) and the managed-database sync
 * (`syncServerPgDatabases`, QA F-21). A section that is sent REPLACES the file
 * completely (fd-backup-config: "no merge — a merge cannot express 'remove this
 * key'"), so the two must agree byte for byte or whichever ran last would
 * silently drop what the other wrote.
 *
 * `PG_DATABASES` is sent ONLY when there are databases (task П6): an empty
 * `PG_DATABASES=` would fail the helper's shape check, and it would mean the
 * same thing as leaving the key out — which is exactly how "the last managed
 * database was just deleted, stop dumping" is expressed.
 */
function sitesConfSection(pgDatabases: string[]): string[] {
  const lines = ['[conf]', `SITES_ROOT=${DEFAULT_SITES_ROOT}`];
  if (pgDatabases.length) lines.push(`PG_DATABASES=${pgDatabases.join(',')}`);
  lines.push('');
  return lines;
}

/**
 * Build the stdin text fd-backup-config expects for one instance.
 *
 * MUST use only keys on the helper's own allowlist (CONF_KEYS/ENV_KEYS in
 * scripts/fd-backup-config, mirrored in scripts/fd-backup) — anything else
 * makes the whole call `die()`. In particular there is no S3_ENDPOINT or
 * S3_BUCKET key: the helper (and the agent that reads its output) only knows
 * RESTIC_REPOSITORY, so endpoint+bucket are folded into that one value
 * (`s3:<endpoint>/<bucket>/repo` — repo/ prefix per spec §6.1, keeps `meta/`
 * out of `restic check`'s view).
 *
 * [conf]/SITES_ROOT is sent only for the `sites` instance: fd-backup's
 * `gather_platform` never reads it, and omitting the section for `platform`
 * leaves that file untouched (fd-backup-config: "an omitted section leaves
 * its file untouched").
 */
export function buildBackupConfigText(
  instance: BackupInstance,
  s3: S3ProvisionCreds,
  repoPassword: string,
  opts: { pgDatabases?: string[] } = {},
): string {
  const repository = resticRepositoryUrl(s3.endpoint, s3.bucket);
  const lines: string[] = [];
  if (instance === 'sites') {
    lines.push(...sitesConfSection(opts.pgDatabases ?? []));
  }
  lines.push(
    '[env]',
    `AWS_ACCESS_KEY_ID=${s3.accessKey}`,
    `AWS_SECRET_ACCESS_KEY=${s3.secretKey}`,
    `AWS_DEFAULT_REGION=${s3.region}`,
    `RESTIC_REPOSITORY=${repository}`,
    '',
  );
  lines.push('[password]', repoPassword, '');
  return lines.join('\n');
}

/**
 * Provision the backup agent on one server: generate+store its repository
 * password, push the restic/S3 config over SSH through fd-backup-config,
 * then enable and start its timer.
 *
 * `restic init` is deliberately NOT run from here — the agent does it itself
 * on its first invocation (`restic snapshots || restic init` in
 * scripts/fd-backup), so a provisioning call that only gets as far as
 * writing config still leaves the timer able to self-heal on its own next
 * tick instead of needing a second panel-side step.
 *
 * Which instance gets provisioned is NOT a caller choice: `platform` only
 * makes sense on the panel's own (local) server, `sites` on every other
 * (remote, SSH-managed) server — see stage-3 plan, Задача 3. The route calls
 * this once per server; provisioning the platform instance is "the same
 * route with the local server's id".
 */
export async function provisionBackupAgent(
  db: DbClient,
  serverId: string,
  resolvePrivateKey: PrivateKeyResolver,
  s3: S3ProvisionCreds,
  opts: { timeout?: number } = {},
): Promise<ProvisionResult> {
  const server = db.select().from(servers).where(eq(servers.id, serverId)).get();
  if (!server) throw new Error(`Server ${serverId} not found`);

  const instances = serverBackupInstances(server);
  const timeout = opts.timeout ?? 30_000;

  // Idempotent password: generate one ONLY if this server has never had one.
  // The agent self-heals its repository with `restic snapshots || init`
  // (scripts/fd-backup) — init runs exactly once, the first time the
  // repository is empty. A re-provision (S3 creds updated, a retry after a
  // timeout — routine) that minted a FRESH password every call would send
  // the agent a password that does not open the already-initialized
  // repository, and restic refuses to re-init one that already has a config
  // — every snapshot taken under the old password becomes unreachable, and
  // the old password is gone the moment this overwrites it. So: reuse the
  // stored password if one exists; only a server being provisioned for the
  // first time gets a new one. Rotating the repository password on purpose
  // (restic `key passwd`) is a distinct, not-yet-built operation — this is
  // only about never silently losing the one that unlocks existing history.
  const passwordKey = repoPasswordSettingKey(serverId);
  const existingPassword = getDecryptedSetting(db, passwordKey);
  // 32 bytes, base64url: the alphabet (A-Za-z0-9-_) is a subset of the
  // helper's printable-ASCII, no-space, no-quote, no-trailing-backslash value
  // rule, and Node's base64url encoding emits no '=' padding to worry about.
  const password = existingPassword ?? randomBytes(32).toString('base64url');
  if (!existingPassword) {
    setEncryptedSetting(db, passwordKey, password);
  }

  const executor = await getExecutor(server, resolvePrivateKey);

  // One pass per instance. A failure part-way leaves the instances already
  // done in place and throws naming the one that broke: provisioning is
  // idempotent (same password, same config), so the fix is simply to run it
  // again once the cause is gone — that is strictly better than unwinding a
  // half-configured agent and losing the part that worked.
  // Task П6: the managed databases this server holds right now. Read once,
  // outside the loop — only the `sites` instance uses it, and re-reading per
  // instance could send two instances two different pictures of the same host.
  const pgDatabases = serverPgDatabaseSlugs(db, serverId);

  for (const instance of instances) {
    const configText = buildBackupConfigText(instance, s3, password, { pgDatabases });

    const configResult = await executor.exec('sudo', [helperPath(), instance], {
      stdin: configText,
      allowNonZero: true,
      timeout,
    });
    if (configResult.exitCode !== 0) {
      throw new Error(
        `fd-backup-config ${instance} failed (exit ${configResult.exitCode}): ${
          configResult.stderr || configResult.stdout
        }`.trim(),
      );
    }

    // Two separate helper calls keep each privileged action explicit. The
    // helper accepts exactly one verb and one validated fd-* unit, so the
    // combined `enable --now` form is intentionally unavailable.
    const unit = `fd-backup@${instance}.timer`;

    const enableResult = await executor.exec('sudo', [systemctlHelper(), 'enable', unit], {
      allowNonZero: true,
      timeout,
    });
    if (enableResult.exitCode !== 0) {
      throw new Error(
        `systemctl enable ${unit} failed (exit ${enableResult.exitCode}): ${
          enableResult.stderr || enableResult.stdout
        }`.trim(),
      );
    }

    const startResult = await executor.exec('sudo', [systemctlHelper(), 'start', unit], {
      allowNonZero: true,
      timeout,
    });
    if (startResult.exitCode !== 0) {
      throw new Error(
        `systemctl start ${unit} failed (exit ${startResult.exitCode}): ${
          startResult.stderr || startResult.stdout
        }`.trim(),
      );
    }
  }

  // ─── Членство роли агента в ролях-владельцах баз (§6.23) ──────────────────
  //
  // Тот же шаг, что в `syncServerPgDatabases`, и здесь он нужен по отдельной
  // причине: «Настроить…» — это путь, на который ссылается сообщение
  // BACKUP_SYNC_FAILED и runbook, то есть ровно то, что владелец нажимает,
  // чтобы починить хост. Без гранта он бы «чинил» и получал прежний зелёный
  // снимок без баз (BKP-F24).
  //
  // Идемпотентно, поэтому повторный провижининг безопасен. Бросает: база
  // без членства не попадёт в снимок, а провижининг обязан отвечать за то,
  // что после него бэкап полон.
  const dbHelper = process.env.FD_DB_HELPER || '/usr/local/lib/frostdeploy/fd-db';
  for (const slug of pgDatabases) {
    const grant = await executor.exec('sudo', [dbHelper, '--grant-backup', slug], {
      allowNonZero: true,
      timeout,
    });
    if (grant.exitCode !== 0) {
      throw new Error(
        `fd-db --grant-backup ${slug} failed (exit ${grant.exitCode}): ${
          grant.stderr || grant.stdout
        }`.trim(),
      );
    }
  }

  // Persisted only once everything above has actually succeeded: a failed
  // provisioning call (bad bucket name, SSH down mid-call) must not leave
  // `runPrune` believing NEW, possibly-bad creds are the ones in effect.
  persistServerS3Creds(db, serverId, s3);

  // Stage 8, task 3 (spec §8.1): with an owner public key configured, drop a
  // sealed copy of the repository password into the bucket it unlocks.
  // Best-effort by design — a bucket that rejects the PUT must not fail a
  // provisioning that already succeeded; POST /api/backups/seal-passwords
  // retries it explicitly. Dynamic import breaks the module cycle
  // (backup-seal.ts imports getServerS3Creds from this file).
  try {
    const sealMod = await import('./backup-seal.js');
    if (sealMod.getOwnerPublicKey(db)) {
      await sealMod.sealServerRepoPassword(db, serverId);
      console.log(`[backup-provision] ${serverId}: sealed repo password uploaded to the bucket`);
    }
  } catch (err) {
    console.error(
      `[backup-provision] ${serverId}: sealed password upload failed (provisioning itself succeeded):`,
      err,
    );
  }

  return { instances };
}

/**
 * The reason a `PG_DATABASES` push did not happen, or `'ok'` when it did.
 * `'not-configured'` is not a failure: a server whose backup agent was never
 * provisioned has no config file to update, and creating one here would mean
 * writing a repository password nobody asked for.
 */
export type PgDatabasesSyncReason = 'ok' | 'not-configured';

export interface PgDatabasesSyncResult {
  synced: boolean;
  reason: PgDatabasesSyncReason;
  /** What the agent was told to dump (empty = the key was removed). */
  slugs: string[];
}

/**
 * Tell one server's backup agent which managed databases it must dump — RIGHT
 * NOW, not at the next provisioning (QA F-21, живой прогон 2026-08-29).
 *
 * The bug this closes reads as "everything is fine" from every angle: backups
 * enabled and green, the run reports success and really does create a snapshot,
 * and the snapshot even contains `<slug>/shared/.env` — the connection string
 * WITH the password. Only the data it points at is missing, because
 * `PG_DATABASES` used to be written exclusively by `provisionBackupAgent`, and
 * a database created afterwards never reached the agent. The owner finds out at
 * restore time, which is the one moment when finding out is useless.
 *
 * Three properties make this safe to call from the create/drop paths:
 *
 *   1. it writes ONLY the `[conf]` section, and only for the `sites` instance
 *      (the only one that has a `[conf]` at all). An omitted section leaves its
 *      file untouched, so neither the S3 credentials nor the repository
 *      password are read, sent, or needed here;
 *   2. it is idempotent — the value is recomputed from the `databases` rows
 *      every time, so a retry, a re-provision and this call all converge;
 *   3. a server whose agent was never provisioned is skipped silently
 *      (`isServerBackupConfigured`), because there is nothing to keep in sync
 *      and no file to create.
 *
 * It THROWS on a helper failure rather than swallowing it: the callers know
 * whether the operation they just performed may be failed (creation: no — the
 * database exists and works, so this becomes a warning) and must decide, which
 * they cannot do if the failure never reaches them.
 */
export async function syncServerPgDatabases(
  db: DbClient,
  serverId: string,
  resolvePrivateKey: PrivateKeyResolver,
  opts: { timeout?: number } = {},
): Promise<PgDatabasesSyncResult> {
  const slugs = serverPgDatabaseSlugs(db, serverId);
  if (!isServerBackupConfigured(db, serverId)) {
    return { synced: false, reason: 'not-configured', slugs };
  }
  const server = db.select().from(servers).where(eq(servers.id, serverId)).get();
  if (!server) throw new Error(`Server ${serverId} not found`);

  const executor = await getExecutor(server, resolvePrivateKey);
  const result = await executor.exec('sudo', [helperPath(), 'sites'], {
    stdin: sitesConfSection(slugs).join('\n'),
    allowNonZero: true,
    timeout: opts.timeout ?? 30_000,
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `fd-backup-config sites failed (exit ${result.exitCode}): ${
        result.stderr || result.stdout
      }`.trim(),
    );
  }

  // ─── Членство роли агента в роли-владельце каждой базы (§6.23) ────────────
  //
  // Сказать агенту ИМЕНА баз мало: с тех пор как он ходит в Postgres своей
  // ролью по локальному сокету (peer-аутентификация вместо недостижимого
  // sudo — BKP-F24), ему нужен ещё и доступ к содержимому. `fd-db --create`
  // выдаёт членство сразу, но здесь путь для всего остального: баз,
  // заведённых ДО этой правки, и повторной сверки после любого изменения
  // списка. Глагол идемпотентен.
  //
  // Ошибка так же фатальна, как несинхронизированный список: без членства
  // `pg_dump` упадёт, и база не попадёт в снимок при зелёном отчёте — ровно
  // то, что этот код и закрывает. Поэтому бросаем, а вызывающий превращает
  // это в предупреждение владельцу (BACKUP_SYNC_FAILED).
  const dbHelper = process.env.FD_DB_HELPER || '/usr/local/lib/frostdeploy/fd-db';
  for (const slug of slugs) {
    const grant = await executor.exec('sudo', [dbHelper, '--grant-backup', slug], {
      allowNonZero: true,
      timeout: opts.timeout ?? 30_000,
    });
    if (grant.exitCode !== 0) {
      throw new Error(
        `fd-db --grant-backup ${slug} failed (exit ${grant.exitCode}): ${
          grant.stderr || grant.stdout
        }`.trim(),
      );
    }
  }
  return { synced: true, reason: 'ok', slugs };
}
