import type { DbClient } from '@fd/db';
import { getDecryptedSetting } from './settings-service.js';
import {
  repoPasswordSettingKey,
  getServerS3Creds,
  resticRepositoryUrl,
} from './backup-provision.js';

/**
 * Shared plumbing for every panel-side restic invocation against a server's
 * S3-backed repository. Extracted from backup-prune.ts (stage 5 task 2) when
 * backup-drill.ts (stage 6 task 2) needed the exact same env-resolution
 * logic — both run restic FROM THE PANEL'S OWN HOST, using the panel's own
 * copy of the restic binary and the FULL S3 credentials + repository
 * password already held in `settings`. See backup-prune.ts's module doc for
 * the full "why this is safe, what changes later" writeup (option B, stage-5
 * named decision) — that reasoning is not repeated per-caller, this is the
 * one place it applies to both callers.
 */

/**
 * Path to the panel's own vendored restic binary. Overridable only for
 * tests (FD_RESTIC_BIN); the real path is where platform-instance
 * provisioning (stage 3, scripts/harden-host.sh's `install_helper`) puts the
 * vendored binary on every hardened host, including the panel's own.
 */
export function resticBin(): string {
  return process.env.FD_RESTIC_BIN || '/usr/local/lib/frostdeploy/restic';
}

export type ResolvedResticEnv =
  | { ok: true; env: Record<string, string> }
  | { ok: false; reason: string };

/**
 * Shape of one entry from `restic snapshots --json`'s stdout — only the
 * fields any caller has ever needed. Shared here (moved out of
 * backup-prune.ts, stage 6 task 3) because backup-drill.ts's scheduler-facing
 * `listDrillCandidates` needs the exact same listing+parsing as
 * `runPrune`'s own snapshot listing, and duplicating the parser risked the
 * two silently drifting on what counts as a valid entry.
 */
export interface ResticSnapshotEntry {
  id?: string;
  short_id?: string;
  time?: string;
  /**
   * Теги снимка. Нужны потому, что репозиторий ОДИН на сервер, а слоёв в нём
   * два (`instance:platform` и `instance:sites`) — см. backup-provision.ts.
   * Кто решает судьбу снимков, обязан знать, чей снимок перед ним: prune для
   * одного инстанса, не различающий тегов, удаляет снимки другого (BKP-F12).
   */
  tags?: string[];
}

/**
 * Тег, которым агент помечает слой: `--tag instance:<инстанс>`.
 *
 * rename-frozen: `instance:platform` / `instance:sites` уже написаны на снимках
 * в общем репозитории. Сменишь написание — фильтрация перестанет их видеть:
 * prune одного слоя снесёт снимки другого (BKP-F12), а восстановление покажет
 * пустой список там, где снимки лежат.
 */
export function instanceTag(instance: string): string {
  return `instance:${instance}`;
}

/**
 * Обратная операция: чей это снимок, по его тегам. `null` — тега нет или он
 * неизвестного вида; звать это «платформой по умолчанию» нельзя, на таком
 * умолчании и строятся ошибки вида BKP-F12/F14.
 */
export function instanceFromTags(tags: string[] | undefined): 'platform' | 'sites' | null {
  for (const candidate of ['platform', 'sites'] as const) {
    if ((tags ?? []).includes(instanceTag(candidate))) return candidate;
  }
  return null;
}

/**
 * Где панель распаковывает снимки для своих собственных операций — drill и
 * гранулярное восстановление (BKP-F13).
 *
 * НЕ в каталоге агента. Раньше здесь стоял `/var/lib/frostdeploy-backup/
 * restore`, но восстановление и проверку делает ПАНЕЛЬ (restic запускается
 * её процессом), а тот каталог — `0750 fd-backup:fd-backup`. Итог, живой
 * прогон 2026-08-17: `EACCES: permission denied, mkdtemp` на каждом запуске,
 * то есть ни одна учебная проверка восстановления и ни одно гранулярное
 * восстановление не работали в принципе.
 *
 * `/var/lib/frostdeploy` — собственный каталог панели, он же в её
 * `ReadWritePaths`, так что песочница юнита эту запись разрешает.
 */
export function panelScratchRoot(): string {
  return process.env.FD_BACKUP_RESTORE_ROOT || '/var/lib/frostdeploy/backup-scratch';
}

/**
 * Parses `restic snapshots --json`'s stdout. Throws on anything that is not
 * a JSON array — every caller turns that into a non-fatal, logged failure,
 * never a crash (see backup-prune.ts's `runPrune`, backup-drill.ts's
 * `listDrillCandidates`).
 */
export function parseResticSnapshotsJson(raw: string): ResticSnapshotEntry[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error('restic snapshots --json did not return an array');
  }
  return parsed as ResticSnapshotEntry[];
}

/**
 * Resolves the restic environment (AWS creds + RESTIC_REPOSITORY +
 * RESTIC_PASSWORD) for one server's repository, or `{ ok: false, reason }`
 * when the server has never been through backup provisioning (no repo
 * password / S3 creds in `settings`) — the caller's well-defined "not
 * configured, skip, try again next window" path.
 *
 * `override` is the TEST-ONLY escape hatch both backup-prune.e2e.test.ts and
 * backup-drill.e2e.test.ts use to point the same production code path at a
 * LOCAL disk repository instead of S3 (no network involved) — see
 * backup-prune.ts's original `resticEnvOverride` doc for why this exists.
 * Production code never sets it.
 */
export function resolveResticEnv(
  db: DbClient,
  serverId: string,
  override?: Record<string, string>,
): ResolvedResticEnv {
  if (override) return { ok: true, env: override };

  const repoPassword = getDecryptedSetting(db, repoPasswordSettingKey(serverId));
  const s3 = getServerS3Creds(db, serverId);
  if (!repoPassword || !s3) {
    return {
      ok: false,
      reason: 'backup is not configured for this server (no repo password or S3 creds in settings)',
    };
  }
  return {
    ok: true,
    env: {
      AWS_ACCESS_KEY_ID: s3.accessKey,
      AWS_SECRET_ACCESS_KEY: s3.secretKey,
      AWS_DEFAULT_REGION: s3.region,
      RESTIC_REPOSITORY: resticRepositoryUrl(s3.endpoint, s3.bucket),
      RESTIC_PASSWORD: repoPassword,
    },
  };
}
