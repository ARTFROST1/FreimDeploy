import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { AwsClient } from 'aws4fetch';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import {
  RESTORE_SUFFIX,
  CANDIDATE_SUFFIX,
  checkRestoreSchema,
  validateSqliteFile,
  type DbClient,
} from '@fd/db';
import { getDecryptedSetting, getSetting } from './settings-service.js';
import { encryptCoreBackup, decryptAnyBackup, type CoreFile } from './backup-crypto.js';
import { snapshotSqlite } from './platform-snapshot.js';

/**
 * Panel backups to any S3-compatible storage (vendor-independent: Cloud.ru,
 * Yandex, Timeweb, MinIO...). The whole panel state is data.db; a snapshot is
 * gzipped, encrypted under the owner's backup passphrase and PUT to the bucket.
 *
 * The passphrase is a separate secret from ENCRYPTION_KEY, but it is STORED on
 * this host encrypted under ENCRYPTION_KEY — so restoring after losing the host
 * needs a copy kept elsewhere. backup-crypto.ts spells out exactly what that
 * does and does not protect.
 *
 * Uses aws4fetch (tiny SigV4 signer over fetch) instead of the full AWS SDK —
 * a few requests, no need for the 100-package client.
 */

// rename-frozen: both the bucket prefix and the object regexp describe copies
// that ALREADY exist in the operator's bucket. Rename either and the old objects
// stop being listed: retention never prunes them (they pile up unbilled-for) and
// the restore window reports "no backups" at the exact moment they are needed.
const KEY_PREFIX = 'frostdeploy/';
const RETENTION = 30;
const OBJECT_RE = /^frostdeploy\/fd-backup-[\dT-]+\.db\.enc$/;

/**
 * Default region for an unfilled "Регион" field. Cloud.ru is the provider the
 * setup copy recommends first (placeholder `https://s3.cloud.ru`), and its S3
 * rejects any other region string with a 403 AuthorizationHeaderMalformed —
 * so the default must be Cloud.ru's own spelling, not Yandex's `ru-central1`
 * (no dash). Single source of truth: the PUT /config zod default and this
 * fallback both import it, so they cannot drift apart again.
 */
export const DEFAULT_S3_REGION = 'ru-central-1';

export interface BackupConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  passphrase: string;
}

export interface BackupObject {
  key: string;
  date: string;
  size: number;
}

export function getBackupConfig(db: DbClient): BackupConfig | null {
  const endpoint = getSetting(db, 'backup_s3_endpoint');
  const region = getSetting(db, 'backup_s3_region') || DEFAULT_S3_REGION;
  const bucket = getSetting(db, 'backup_s3_bucket');
  const accessKey = getDecryptedSetting(db, 'backup_s3_access_key');
  const secretKey = getDecryptedSetting(db, 'backup_s3_secret_key');
  const passphrase = getDecryptedSetting(db, 'backup_passphrase');
  if (!endpoint || !bucket || !accessKey || !secretKey || !passphrase) return null;
  return { endpoint, region, bucket, accessKey, secretKey, passphrase };
}

export function isBackupConfigured(db: DbClient): boolean {
  return getBackupConfig(db) !== null;
}

/** Path-style base URL (bucket in the path) — what Russian S3 providers expect */
function baseUrl(cfg: BackupConfig): string {
  return `${cfg.endpoint.replace(/\/+$/, '')}/${cfg.bucket}`;
}

/**
 * URL of one object. The key ALWAYS travels whole, prefix included: an earlier
 * version stripped KEY_PREFIX here while the listing still asked for it, so
 * every backup landed in the bucket root and the panel saw an empty list —
 * retention never pruned and restore had nothing to offer. Segments are encoded
 * individually so a future key with unusual characters cannot break the path.
 */
function objectUrl(cfg: BackupConfig, key: string): string {
  return `${baseUrl(cfg)}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

function makeClient(cfg: BackupConfig): AwsClient {
  return new AwsClient({
    accessKeyId: cfg.accessKey,
    secretAccessKey: cfg.secretKey,
    region: cfg.region,
    service: 's3',
  });
}

async function s3Fetch(
  client: AwsClient,
  url: string,
  init?: { method?: string; body?: Uint8Array },
): Promise<Response> {
  const res = await client.fetch(url, init as RequestInit | undefined);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`S3 ${init?.method ?? 'GET'} ${res.status}: ${text.slice(0, 300)}`);
  }
  return res;
}

/** Verify credentials + bucket access without writing (list with max 1 key). */
export async function testBackupConnection(cfg: BackupConfig): Promise<void> {
  const client = makeClient(cfg);
  await s3Fetch(client, `${baseUrl(cfg)}?list-type=2&max-keys=1`);
}

function parseListXml(xml: string): { key: string; size: number; lastModified: string }[] {
  const out: { key: string; size: number; lastModified: string }[] = [];
  for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const block = m[1]!;
    const key = block.match(/<Key>([\s\S]*?)<\/Key>/)?.[1] ?? '';
    const size = Number(block.match(/<Size>(\d+)<\/Size>/)?.[1] ?? '0');
    const lastModified = block.match(/<LastModified>([\s\S]*?)<\/LastModified>/)?.[1] ?? '';
    if (key) out.push({ key, size, lastModified });
  }
  return out;
}

/** Backstop only. The monotonic check below normally catches a server that
 *  ignores our continuation on the SECOND page; this bounds anything else. */
const MAX_LIST_PAGES = 1000;

async function listRaw(cfg: BackupConfig, client: AwsClient): Promise<BackupObject[]> {
  const out: BackupObject[] = [];
  let token: string | null = null;
  let marker: string | null = null;

  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const qs = new URLSearchParams({ 'list-type': '2', prefix: KEY_PREFIX });
    if (token) {
      qs.set('continuation-token', token);
    } else if (marker) {
      // `start-after` is THE documented ListObjectsV2 parameter for continuing
      // by key. `key-marker` is NOT one: it belongs to ListObjectVersions and
      // ListMultipartUploads, and the earlier version of this function sent
      // only that — so against any server that ignores unknown query
      // parameters (most of them) the loop re-fetched page one to the cap.
      // It still travels alongside, because the Cloud.ru documentation
      // describes it and some S3-compatible servers do honour it; it is simply
      // never the only means of continuation any more.
      qs.set('start-after', marker);
      qs.set('key-marker', marker);
    }

    const res = await s3Fetch(client, `${baseUrl(cfg)}?${qs.toString()}`);
    const xml = await res.text();
    const parsed = parseListXml(xml);
    out.push(
      ...parsed
        .filter((o) => OBJECT_RE.test(o.key))
        .map((o) => ({ key: o.key, size: o.size, date: o.lastModified })),
    );

    if (!/<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml)) {
      return out.sort((a, b) => b.key.localeCompare(a.key));
    }
    token = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/)?.[1] ?? null;
    const nextMarker = parsed.length ? (parsed[parsed.length - 1]!.key ?? null) : null;
    if (!token && !nextMarker) {
      throw new Error('S3 listing is truncated but the server gave no way to continue');
    }
    // ListObjectsV2 returns keys in ascending order, so a page that continues
    // an earlier one must end strictly further along. Anything else means the
    // server did not act on what we sent, and every further request would
    // return the same page: a thousand signed requests and a million duplicate
    // entries in memory to reach the same conclusion.
    if (marker !== null && nextMarker !== null && nextMarker <= marker) {
      throw new Error(
        `S3 listing is not advancing: the page after "${marker}" ended at "${nextMarker}". ` +
          'The server is ignoring both continuation-token and start-after.',
      );
    }
    marker = nextMarker;
  }
  throw new Error(`S3 listing did not finish within ${MAX_LIST_PAGES} pages`);
}

export async function listS3Backups(db: DbClient): Promise<BackupObject[]> {
  const cfg = getBackupConfig(db);
  if (!cfg) throw new Error('Backup is not configured');
  return listRaw(cfg, makeClient(cfg));
}

async function pruneS3Backups(cfg: BackupConfig, client: AwsClient): Promise<void> {
  const objects = await listRaw(cfg, client);
  for (const o of objects.slice(RETENTION)) {
    await s3Fetch(client, objectUrl(cfg, o.key), { method: 'DELETE' });
  }
}

/**
 * The platform core going into the FDBK2 blob (stage 8, task 2 — spec §11):
 * portal.db is taken with the same VACUUM-INTO mechanics the platform
 * snapshot uses (foreign writing process), and STRICTLY paired with
 * portal.env — a portal database without its PORTAL_ENCRYPTION_KEY is
 * ciphertext nobody can open (`ensurePortalEnv` would mint a NEW key on
 * restore, spec §1.6). Unlike snapshotPlatform's PortalPairError this path
 * SKIPS the pair with a loud log instead of failing the whole backup: the
 * daily off-host copy of data.db must not die because the portal is
 * half-installed. panel.env carries ENCRYPTION_KEY — without it a restored
 * data.db is mostly ciphertext too (spec §4.1).
 */
function portalDirPath(): string {
  return process.env.FD_PORTAL_DIR || '/var/lib/frostdeploy-portal';
}
function panelEnvPath(): string {
  return process.env.FD_PANEL_ENV_FILE || '/opt/frostdeploy/.env';
}

async function gatherCoreFiles(snapPath: string, tmpDir: string): Promise<CoreFile[]> {
  const files: CoreFile[] = [{ name: 'data.db', data: readFileSync(snapPath) }];

  const portalDb = join(portalDirPath(), 'portal.db');
  const portalEnv = join(portalDirPath(), 'portal.env');
  if (existsSync(portalDb)) {
    if (!existsSync(portalEnv)) {
      console.error(
        '[backup] portal.db exists without portal.env — portal is SKIPPED from the offsite blob ' +
          '(a portal database without PORTAL_ENCRYPTION_KEY cannot be decrypted after restore)',
      );
    } else {
      const portalSnap = join(tmpDir, 'portal-snap.db');
      await snapshotSqlite(portalDb, portalSnap);
      files.push({ name: 'portal.db', data: readFileSync(portalSnap) });
      files.push({ name: 'portal.env', data: readFileSync(portalEnv) });
    }
  }

  if (existsSync(panelEnvPath())) {
    files.push({ name: 'panel.env', data: readFileSync(panelEnvPath()) });
  }
  return files;
}

export async function createS3Backup(db: DbClient, sqlite: SqliteDatabase): Promise<BackupObject> {
  const cfg = getBackupConfig(db);
  if (!cfg) throw new Error('Backup is not configured');

  const tmpDir = mkdtempSync(join(tmpdir(), 'fd-backup-'));
  const snapPath = join(tmpDir, `snap-${randomBytes(4).toString('hex')}.db`);
  try {
    sqlite.pragma('wal_checkpoint(TRUNCATE)');
    await sqlite.backup(snapPath);

    const blob = await encryptCoreBackup(await gatherCoreFiles(snapPath, tmpDir), cfg.passphrase);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const key = `${KEY_PREFIX}fd-backup-${stamp}.db.enc`;

    const client = makeClient(cfg);
    await s3Fetch(client, objectUrl(cfg, key), { method: 'PUT', body: blob });

    // The object is in the bucket from here on, so nothing below may reject:
    // a listing failure inside the prune would be reported to the operator as
    // "Backup failed" (500 from POST /api/backups, FAILED in the scheduler log)
    // for a backup that actually succeeded. Retention slipping by a day is a
    // far smaller problem than believing the backups are broken.
    await pruneS3Backups(cfg, client).catch((err: unknown) =>
      console.error('[backup] retention prune failed (the upload itself succeeded):', err),
    );
    return { key, date: new Date().toISOString(), size: blob.length };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function restoreS3Backup(db: DbClient, dbPath: string, key: string): Promise<void> {
  if (!OBJECT_RE.test(key)) throw new Error('Invalid backup key');
  const cfg = getBackupConfig(db);
  if (!cfg) throw new Error('Backup is not configured');

  const client = makeClient(cfg);
  const res = await s3Fetch(client, objectUrl(cfg, key));
  const blob = Buffer.from(await res.arrayBuffer());
  // Opens both formats: legacy FDBK1 (bare data.db) and FDBK2 (platform
  // core container). Throws on wrong passphrase either way.
  const { format, files } = await decryptAnyBackup(blob, cfg.passphrase);
  const dataDb = files.find((f) => f.name === 'data.db');
  if (!dataDb) throw new Error('Backup contains no data.db');
  const plaintext = dataDb.data;

  // FDBK2 extras (portal.db / portal.env / panel.env) are NOT applied by the
  // panel — the portal is a different service with its own directory the
  // panel deliberately cannot write into (ProtectSystem=strict). They are
  // laid out next to the database for the operator, with the runbook step
  // (docs/runbooks/07-restore.md). Named decision, stage 8 task 2.
  if (format === 'FDBK2') {
    const extras = files.filter((f) => f.name !== 'data.db');
    if (extras.length > 0) {
      const outDir = `${dbPath}.portal-restore`;
      mkdirSync(outDir, { recursive: true });
      for (const f of extras) {
        writeFileSync(join(outDir, f.name), f.data, { mode: 0o600 });
      }
      console.log(
        `[restore] FDBK2 extras (${extras.map((f) => f.name).join(', ')}) written to ${outDir} — ` +
          'apply to the portal manually, see docs/runbooks/07-restore.md',
      );
    }
  }

  // Validate the candidate before it ever becomes the staged restore file: a
  // 15-byte header check alone lets a truncated download or an empty file
  // through (PRAGMA integrity_check even says "ok" on a zero-length file).
  // validateSqliteFile does a real quick_check + page_count instead.
  //
  // The candidate is written NEXT TO dbPath, not under tmpdir(): on a real
  // host /tmp and the panel's data directory can be different filesystems,
  // and renameSync across filesystems throws EXDEV.
  // CANDIDATE_SUFFIX comes from @fd/db, which sweeps orphaned candidates on
  // boot: the same literal written twice would let a rename here switch that
  // sweep off without a word.
  const probePath = `${dbPath}${CANDIDATE_SUFFIX}`;
  try {
    writeFileSync(probePath, plaintext);
    const verdict = validateSqliteFile(probePath);
    if (!verdict.ok) throw new Error(`Restored data is not a usable database: ${verdict.reason}`);
    // ─── Гейт версии схемы (§6.5) ─────────────────────────────────────────
    //
    // Тройная валидация выше отвечает «это вообще база?», но не «эта база из
    // ЭТОГО будущего?». Снимок с БОЛЕЕ НОВОЙ панели проходит её идеально:
    // drizzle к базе, которая впереди журнала, не применяет НИЧЕГО и не
    // жалуется, поэтому автооткат в index.ts (он срабатывает только когда
    // `runMigrations` бросает) такой случай не ловит. Панель просто
    // поднимается на схеме из будущего и падает на первом же запросе, который
    // тронет незнакомую колонку.
    //
    // Данных хватало давно — snapshot-manifest.ts считает `migrations_head` с
    // этапа 2, — не было проводки. Гейт спрашивает саму базу-кандидата, а не
    // манифест: у панельного S3-бэкапа манифеста нет вовсе.
    const schemaVerdict = checkRestoreSchema(probePath);
    if (!schemaVerdict.ok) {
      throw new Error(`Restore refused: ${schemaVerdict.message}`);
    }
    // Stage next to the live DB; the next boot swaps it in (applyStagedRestore).
    // We deliberately do NOT close the live handle here — other requests may
    // still be mid-flight (AUDIT T2.4). The caller triggers a restart.
    renameSync(probePath, `${dbPath}${RESTORE_SUFFIX}`);
  } finally {
    // The sidecars too. A snapshot is a WAL database, so validateSqliteFile's
    // read-only open HAS to create `<candidate>-wal`/`-shm`, and a read-only
    // connection cannot delete them on close — deleting only the candidate
    // left those two in the data directory permanently, on every restore,
    // successful or not.
    rmSync(probePath, { force: true });
    for (const ext of ['-wal', '-shm']) rmSync(`${probePath}${ext}`, { force: true });
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
let initialTimer: ReturnType<typeof setTimeout> | null = null;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Slightly after the local scheduler's 60s so the two do not checkpoint at once. */
const INITIAL_S3_BACKUP_DELAY_MS = 90_000;

/**
 * Daily off-host backup, only when configured. Safe no-op when S3 isn't set up.
 *
 * The delayed first run is not decoration. `setInterval` alone fires 24h after
 * start, so every restart pushed the first upload another day out — and the
 * panel host is restarted by every release. The local scheduler learned this
 * the hard way (backup-service.ts); this one had the same bug untouched, which
 * meant the ONE copy that survives losing the host never left it.
 */
export function scheduleS3Backup(db: DbClient, sqlite: SqliteDatabase): void {
  if (timer) return;

  const run = (label: string) => {
    // Never throw from a timer: an unhandled exception here would take the
    // whole panel down. The `.catch()` below only covers the async half —
    // `isBackupConfigured` is a SYNCHRONOUS better-sqlite3 read, and
    // SQLITE_CORRUPT, SQLITE_BUSY or a closed handle throws straight out of the
    // callback, past every promise handler. The local scheduler
    // (backup-service.ts) has had this guard from the start; this one did not.
    try {
      if (!isBackupConfigured(db)) return;
      // Calls the module-local binding directly (not `exports.createS3Backup`),
      // so a `vi.spyOn(module, 'createS3Backup')` in a test will NOT see this
      // call under vitest's ESM transform — the schedule test observes the real
      // HTTP upload instead. See s3-backup-schedule.test.ts for the story.
      void createS3Backup(db, sqlite)
        .then((b) => console.log(`[backup] ${label} uploaded ${b.key} (${b.size} bytes)`))
        .catch((err: unknown) => console.error(`[backup] ${label} FAILED:`, err));
    } catch (err) {
      console.error(`[backup] ${label} FAILED:`, err);
    }
  };

  initialTimer = setTimeout(() => run('Startup backup'), INITIAL_S3_BACKUP_DELAY_MS);
  initialTimer.unref();

  timer = setInterval(() => run('Auto-backup'), DAY_MS);
  timer.unref();
}

/** Test hook: clears both timers so a suite does not leak them between cases. */
export function stopS3Backup(): void {
  if (timer) clearInterval(timer);
  if (initialTimer) clearTimeout(initialTimer);
  timer = null;
  initialTimer = null;
}
