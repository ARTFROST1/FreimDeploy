import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, settings } from '@fd/db';
import { eq } from 'drizzle-orm';
import type { DbClient } from '@fd/db';
import type { Executor, ExecOpts, ExecResult } from '../../lib/executor/types.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

/**
 * Provisioning pushes a real secret (S3 access/secret key + a freshly minted
 * repository password) onto a server over SSH through the validating root
 * helper fd-backup-config (scripts/fd-backup-config), then flips its timer
 * on. These tests never run that shell script — they check the STRUCTURE of
 * what would be sent it against the helper's own allowlist (CONF_KEYS/
 * ENV_KEYS, read straight from the helper's source below) and that the
 * calling sequence matches the two sudoers globs harden-host.sh actually
 * grants (`systemctl enable fd-*`, `systemctl start fd-*` — NOT the combined
 * `enable --now` form).
 */

// Mirrors scripts/fd-backup-config's own CONF_KEYS/ENV_KEYS (that file is the
// KEEP-IN-SYNC source; this list exists only so the test can assert "nothing
// outside the allowlist was sent" without shelling out to bash).
const HELPER_CONF_KEYS = new Set([
  'SITES_ROOT',
  'INCLUDE_PATHS',
  'EXCLUDE_PATHS',
  // Task П6: managed Postgres databases to dump into the snapshot.
  'PG_DATABASES',
]);
const HELPER_ENV_KEYS = new Set([
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_DEFAULT_REGION',
  'RESTIC_REPOSITORY',
  'RESTIC_CACHE_DIR',
  'RESTIC_COMPRESSION',
]);
// fd-backup-config's VALUE_RE: printable ASCII, no space, no control char.
const HELPER_VALUE_RE = /^[!-~]+$/;

interface ParsedConfig {
  conf: Record<string, string>;
  env: Record<string, string>;
  passwordLines: string[];
  sectionOrder: string[];
}

type Section = 'conf' | 'env' | 'password' | '';

/** A structural stand-in for fd-backup-config's own parser (see its header). */
function parseConfigText(text: string): ParsedConfig {
  const result: ParsedConfig = { conf: {}, env: {}, passwordLines: [], sectionOrder: [] };
  let section: Section = '';
  for (const raw of text.split('\n')) {
    const line = raw;
    if (line === '[conf]' || line === '[env]' || line === '[password]') {
      section = line.slice(1, -1) as Section;
      result.sectionOrder.push(section);
      continue;
    }
    if (line === '') continue;
    if (section === 'password') {
      result.passwordLines.push(line);
      continue;
    }
    if (section === 'conf' || section === 'env') {
      const eq = line.indexOf('=');
      expect(eq).toBeGreaterThan(0);
      const key = line.slice(0, eq);
      const value = line.slice(eq + 1);
      expect(HELPER_VALUE_RE.test(value)).toBe(true);
      if (section === 'conf') {
        expect(HELPER_CONF_KEYS.has(key)).toBe(true);
        result.conf[key] = value;
      } else {
        expect(HELPER_ENV_KEYS.has(key)).toBe(true);
        result.env[key] = value;
      }
    }
  }
  return result;
}

function fakeExecutor(results: ExecResult[] = []) {
  const calls: Array<{ cmd: string; args: string[]; opts?: ExecOpts }> = [];
  let i = 0;
  const exec = vi.fn(async (cmd: string, args: string[], opts?: ExecOpts) => {
    calls.push({ cmd, args, opts });
    const r = results[i] ?? { stdout: '', stderr: '', exitCode: 0 };
    i++;
    return r;
  });
  const executor = {
    target: 'test',
    exec,
    execShell: vi.fn(),
    writeFile: vi.fn(),
    readFile: vi.fn(),
    fileExists: vi.fn(),
  } as unknown as Executor;
  return { executor, calls };
}

let currentExecutor: Executor;
const getExecutorMock = vi.fn(async () => currentExecutor);

vi.mock('../../lib/executor/index.js', async () => {
  const actual = await vi.importActual<object>('../../lib/executor/index.js');
  return {
    ...actual,
    getExecutor: (...args: unknown[]) => getExecutorMock(...(args as [])),
  };
});

const resolvePrivateKey = vi.fn(async () => 'fake-key');

import {
  provisionBackupAgent,
  buildBackupConfigText,
  repoPasswordSettingKey,
  s3CredsSettingKey,
  getServerS3Creds,
  resticRepositoryUrl,
  syncServerPgDatabases,
  DEFAULT_SITES_ROOT,
} from '../backup-provision.js';
import { getDecryptedSetting, setEncryptedSetting } from '../settings-service.js';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedServer(db: DbClient, id: string, isLocal: boolean): void {
  db.insert(servers).values({ id, name: id, host: '203.0.113.10', isLocal, sshKeyId: null }).run();
}

const S3 = {
  endpoint: 'https://s3.cloud.ru',
  region: 'ru-central-1',
  bucket: 'fd-backups-srv-1',
  accessKey: 'AKIAEXAMPLE',
  secretKey: 'super-secret-key-value',
};

/**
 * Проект + управляемая база на нём. На модульном уровне, а не внутри
 * describe: тем же фикстурам нужны и провижининг (гранты §6.23), и
 * синхронизация списка.
 */
function seedDatabaseRow(db: DbClient, serverId: string, slug: string, status = 'ready'): void {
  const project = db
    .insert(schema.projects)
    .values({
      name: slug,
      serverId,
      repoUrl: `https://github.com/acme/${slug}`,
      kind: 'node',
      baseDir: `/srv/frostdeploy/${slug}`,
      serviceName: `fd-${slug}`,
    })
    .returning({ id: schema.projects.id })
    .get();
  db.insert(schema.databases)
    .values({
      projectId: project.id,
      serverId,
      slug,
      engine: 'postgres',
      dbName: `fdb_${slug.replace(/-/g, '_')}`,
      dbUser: `fdb_${slug.replace(/-/g, '_')}`,
      passwordEnc: 'enc',
      status: status as 'ready',
    })
    .run();
}

describe('buildBackupConfigText', () => {
  it('produces a [conf]/[env]/[password] document fd-backup-config would accept for sites', () => {
    const text = buildBackupConfigText('sites', S3, 'pw-123');
    const parsed = parseConfigText(text);

    expect(parsed.conf.SITES_ROOT).toBe(DEFAULT_SITES_ROOT);
    expect(parsed.env.AWS_ACCESS_KEY_ID).toBe(S3.accessKey);
    expect(parsed.env.AWS_SECRET_ACCESS_KEY).toBe(S3.secretKey);
    expect(parsed.env.AWS_DEFAULT_REGION).toBe(S3.region);
    expect(parsed.env.RESTIC_REPOSITORY).toBe('s3:https://s3.cloud.ru/fd-backups-srv-1/repo');
    expect(parsed.passwordLines).toEqual(['pw-123']);
    // Section order matters for readability but not correctness (the helper
    // accepts any order) — what matters is each appears at most once.
    expect(new Set(parsed.sectionOrder).size).toBe(parsed.sectionOrder.length);
  });

  it('never sends S3_ENDPOINT or S3_BUCKET as bare keys — they are not on the helper allowlist', () => {
    const text = buildBackupConfigText('sites', S3, 'pw-123');
    expect(text).not.toMatch(/^S3_ENDPOINT=/m);
    expect(text).not.toMatch(/^S3_BUCKET=/m);
  });

  /**
   * Task П6. The agent dumps a managed database only if it is told which ones
   * exist — and the key it is told through must be on BOTH allowlists
   * (scripts/fd-backup-config writes it, scripts/fd-backup reads it), or the
   * panel reports a successful provisioning of a setting that does nothing.
   */
  it('sends PG_DATABASES for sites when the server has managed databases', () => {
    const text = buildBackupConfigText('sites', S3, 'pw-123', {
      pgDatabases: ['les-mubles', 'shop'],
    });
    expect(parseConfigText(text).conf.PG_DATABASES).toBe('les-mubles,shop');
  });

  it('omits PG_DATABASES entirely when there are none', () => {
    // An empty `PG_DATABASES=` would fail the helper's shape check, and it
    // means exactly what leaving the key out means.
    const text = buildBackupConfigText('sites', S3, 'pw-123', { pgDatabases: [] });
    expect(text).not.toMatch(/^PG_DATABASES/m);
    expect(buildBackupConfigText('sites', S3, 'pw-123')).not.toMatch(/^PG_DATABASES/m);
  });

  it('never sends PG_DATABASES to the platform instance (it has no [conf] at all)', () => {
    const text = buildBackupConfigText('platform', S3, 'pw-123', { pgDatabases: ['shop'] });
    expect(text).not.toMatch(/^PG_DATABASES/m);
  });

  it('omits [conf] entirely for the platform instance', () => {
    const text = buildBackupConfigText('platform', S3, 'pw-123');
    const parsed = parseConfigText(text);
    expect(parsed.sectionOrder).not.toContain('conf');
    expect(parsed.env.RESTIC_REPOSITORY).toBe('s3:https://s3.cloud.ru/fd-backups-srv-1/repo');
  });
});

describe('provisionBackupAgent', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    getExecutorMock.mockClear();
  });

  it('provisions the "sites" instance for a remote server: config then enable then start, in order', async () => {
    seedServer(db, 'srv-remote', false);
    const { executor, calls } = fakeExecutor();
    currentExecutor = executor;

    const result = await provisionBackupAgent(db, 'srv-remote', resolvePrivateKey, S3);

    expect(result.instances).toEqual(['sites']);
    expect(calls).toHaveLength(3);

    expect(calls[0]!.cmd).toBe('sudo');
    expect(calls[0]!.args).toEqual(['/usr/local/lib/frostdeploy/fd-backup-config', 'sites']);
    expect(typeof calls[0]!.opts?.stdin).toBe('string');
    const parsed = parseConfigText(calls[0]!.opts!.stdin!);
    expect(parsed.conf.SITES_ROOT).toBe(DEFAULT_SITES_ROOT);

    expect(calls[1]!.cmd).toBe('sudo');
    expect(calls[1]!.args).toEqual([
      '/usr/local/lib/frostdeploy/fd-systemctl',
      'enable',
      'fd-backup@sites.timer',
    ]);

    expect(calls[2]!.cmd).toBe('sudo');
    expect(calls[2]!.args).toEqual([
      '/usr/local/lib/frostdeploy/fd-systemctl',
      'start',
      'fd-backup@sites.timer',
    ]);
  });

  /**
   * BKP-F2, found on the live run 2026-08-16: the panel's own host is the
   * PRIMARY deployment of this product (panel + client sites on one machine,
   * extra servers hold sites only). It must back up BOTH layers — the old
   * one-instance-per-server rule left every project's shared/ tree, Caddy's
   * certificates and /etc/frostdeploy out of the repository entirely while
   * still reporting a green backup. Spec §5's diagram always showed two
   * timers on that host; the code had drifted from it.
   */
  it('provisions BOTH instances for the local server — platform AND sites', async () => {
    seedServer(db, 'srv-local', true);
    const { executor, calls } = fakeExecutor();
    currentExecutor = executor;

    const result = await provisionBackupAgent(db, 'srv-local', resolvePrivateKey, S3);

    expect(result.instances).toEqual(['platform', 'sites']);
    expect(calls).toHaveLength(6);

    expect(calls[0]!.args).toEqual(['/usr/local/lib/frostdeploy/fd-backup-config', 'platform']);
    expect(calls[1]!.args).toEqual([
      '/usr/local/lib/frostdeploy/fd-systemctl',
      'enable',
      'fd-backup@platform.timer',
    ]);
    expect(calls[2]!.args).toEqual([
      '/usr/local/lib/frostdeploy/fd-systemctl',
      'start',
      'fd-backup@platform.timer',
    ]);

    expect(calls[3]!.args).toEqual(['/usr/local/lib/frostdeploy/fd-backup-config', 'sites']);
    expect(calls[4]!.args).toEqual([
      '/usr/local/lib/frostdeploy/fd-systemctl',
      'enable',
      'fd-backup@sites.timer',
    ]);
    expect(calls[5]!.args).toEqual([
      '/usr/local/lib/frostdeploy/fd-systemctl',
      'start',
      'fd-backup@sites.timer',
    ]);

    // The sites instance must carry the sites root; the platform one must not
    // (its [conf] section is empty by design — see the buildBackupConfigText
    // tests above), and BOTH must get the same repository password: one
    // repository per server, two instances tagged inside it.
    const sitesConf = parseConfigText(calls[3]!.opts!.stdin!);
    expect(sitesConf.conf.SITES_ROOT).toBe(DEFAULT_SITES_ROOT);
    const platformConf = parseConfigText(calls[0]!.opts!.stdin!);
    expect(sitesConf.passwordLines).toEqual(platformConf.passwordLines);
  });

  it('encrypts the generated repository password in settings, not plaintext', async () => {
    seedServer(db, 'srv-remote', false);
    const { executor, calls } = fakeExecutor();
    currentExecutor = executor;

    await provisionBackupAgent(db, 'srv-remote', resolvePrivateKey, S3);

    const key = repoPasswordSettingKey('srv-remote');
    const row = db.select().from(settings).where(eq(settings.key, key)).get();
    expect(row).toBeDefined();
    expect(row!.isEncrypted).toBe(true);
    expect(row!.value).not.toContain('pw-'); // sanity: not plaintext-echoed

    // The password actually written matches the one sent to the helper.
    const parsed = parseConfigText(calls[0]!.opts!.stdin!);
    const decrypted = getDecryptedSetting(db, key);
    expect(parsed.passwordLines).toEqual([decrypted]);
  });

  it('generates a password fd-backup-config would accept (32 random bytes, base64url)', async () => {
    seedServer(db, 'srv-remote', false);
    const { executor } = fakeExecutor();
    currentExecutor = executor;

    await provisionBackupAgent(db, 'srv-remote', resolvePrivateKey, S3);

    const decrypted = getDecryptedSetting(db, repoPasswordSettingKey('srv-remote'))!;
    expect(HELPER_VALUE_RE.test(decrypted)).toBe(true);
    expect(decrypted.length).toBeGreaterThanOrEqual(40); // 32 bytes base64url, no padding
  });

  it('reuses the existing repository password on a second provisioning call (never loses backup history)', async () => {
    // The agent self-heals its repository with `restic snapshots || init`
    // (init runs exactly once, the first time). A re-provision that minted a
    // FRESH password every call would send the agent a password that cannot
    // open the already-initialized repository, and restic refuses to
    // re-init one with an existing config — every snapshot taken under the
    // old password becomes unreachable, right as the old password is
    // overwritten. Re-provisioning (S3 creds updated, a retry after a
    // timeout) is routine, so this must never happen.
    seedServer(db, 'srv-remote', false);
    const key = repoPasswordSettingKey('srv-remote');

    const first = fakeExecutor();
    currentExecutor = first.executor;
    await provisionBackupAgent(db, 'srv-remote', resolvePrivateKey, S3);
    const passwordAfterFirst = getDecryptedSetting(db, key);

    const second = fakeExecutor();
    currentExecutor = second.executor;
    await provisionBackupAgent(db, 'srv-remote', resolvePrivateKey, {
      ...S3,
      accessKey: 'AKIAROTATED', // simulate "update S3 creds" — the routine case
    });
    const passwordAfterSecond = getDecryptedSetting(db, key);

    expect(passwordAfterSecond).toBe(passwordAfterFirst);

    // And the password actually SENT to the agent the second time is the
    // same one the repository was initialized with, not a fresh one.
    const parsedSecond = parseConfigText(second.calls[0]!.opts!.stdin!);
    expect(parsedSecond.passwordLines).toEqual([passwordAfterFirst]);
    // The S3 creds DID get updated — idempotency is scoped to the password only.
    expect(parsedSecond.env.AWS_ACCESS_KEY_ID).toBe('AKIAROTATED');
  });

  it('throws with the helper stderr and never calls systemctl when fd-backup-config fails', async () => {
    seedServer(db, 'srv-remote', false);
    const { executor, calls } = fakeExecutor([
      { stdout: '', stderr: 'fd-backup-config: bad bucket name', exitCode: 1 },
    ]);
    currentExecutor = executor;

    await expect(provisionBackupAgent(db, 'srv-remote', resolvePrivateKey, S3)).rejects.toThrow(
      // The instance now appears in the message: with two instances on a
      // local server, "which one failed" is the first thing an operator asks.
      /fd-backup-config sites failed \(exit 1\).*bad bucket name/s,
    );
    expect(calls).toHaveLength(1); // no systemctl calls after a failed config push
  });

  it('throws and does not call start when enable fails', async () => {
    seedServer(db, 'srv-remote', false);
    const { executor, calls } = fakeExecutor([
      { stdout: '', stderr: '', exitCode: 0 }, // fd-backup-config ok
      { stdout: '', stderr: 'Failed to enable unit', exitCode: 1 }, // enable fails
    ]);
    currentExecutor = executor;

    await expect(provisionBackupAgent(db, 'srv-remote', resolvePrivateKey, S3)).rejects.toThrow(
      /systemctl enable fd-backup@sites\.timer failed \(exit 1\)/,
    );
    expect(calls).toHaveLength(2); // config + enable, never start
  });

  it('rejects an unknown server id', async () => {
    const { executor } = fakeExecutor();
    currentExecutor = executor;
    await expect(provisionBackupAgent(db, 'does-not-exist', resolvePrivateKey, S3)).rejects.toThrow(
      /Server does-not-exist not found/,
    );
  });

  // Stage 5 task 2 (backup-prune.ts's named decision, option B): the panel
  // runs `forget --prune` itself, unattended, once a week — it needs the S3
  // creds durably, not just for the length of this SSH call.
  describe('S3 credential persistence (stage 5, for panel-side prune)', () => {
    it('persists the S3 creds encrypted so getServerS3Creds can read them back', async () => {
      seedServer(db, 'srv-remote', false);
      const { executor } = fakeExecutor();
      currentExecutor = executor;

      expect(getServerS3Creds(db, 'srv-remote')).toBeNull();

      await provisionBackupAgent(db, 'srv-remote', resolvePrivateKey, S3);

      const row = db
        .select()
        .from(settings)
        .where(eq(settings.key, s3CredsSettingKey('srv-remote')))
        .get();
      expect(row).toBeDefined();
      expect(row!.isEncrypted).toBe(true);
      expect(row!.value).not.toContain(S3.secretKey); // sanity: not plaintext-echoed

      expect(getServerS3Creds(db, 'srv-remote')).toEqual(S3);
    });

    it('overwrites stored S3 creds on re-provisioning — rotation, unlike the repo password, is safe', async () => {
      seedServer(db, 'srv-remote', false);
      const first = fakeExecutor();
      currentExecutor = first.executor;
      await provisionBackupAgent(db, 'srv-remote', resolvePrivateKey, S3);

      const rotated = { ...S3, accessKey: 'AKIAROTATED', secretKey: 'rotated-secret-value' };
      const second = fakeExecutor();
      currentExecutor = second.executor;
      await provisionBackupAgent(db, 'srv-remote', resolvePrivateKey, rotated);

      expect(getServerS3Creds(db, 'srv-remote')).toEqual(rotated);
    });

    it('does NOT persist S3 creds when fd-backup-config fails', async () => {
      seedServer(db, 'srv-remote', false);
      const { executor } = fakeExecutor([
        { stdout: '', stderr: 'fd-backup-config: bad bucket name', exitCode: 1 },
      ]);
      currentExecutor = executor;

      await expect(provisionBackupAgent(db, 'srv-remote', resolvePrivateKey, S3)).rejects.toThrow();
      expect(getServerS3Creds(db, 'srv-remote')).toBeNull();
    });
  });
  /**
   * §6.23 — «Настроить…» обязан чинить хост целиком.
   *
   * Это тот путь, на который ссылаются и BACKUP_SYNC_FAILED, и runbook: его
   * нажимают, чтобы починить бэкап. Без выдачи членства владелец «чинил» бы
   * хост и получал прежний зелёный снимок без баз — BKP-F24 ровно в том же
   * виде, только теперь с ощущением, что меры приняты.
   */
  it('выдаёт роли агента членство в каждой управляемой базе сервера', async () => {
    seedServer(db, 'srv-remote', false);
    seedDatabaseRow(db, 'srv-remote', 'shop');
    seedDatabaseRow(db, 'srv-remote', 'les-mubles');
    const { executor, calls } = fakeExecutor();
    currentExecutor = executor;

    await provisionBackupAgent(db, 'srv-remote', resolvePrivateKey, S3);

    const grants = calls.filter((c) => c.args.includes('--grant-backup')).map((c) => c.args);
    expect(grants).toEqual([
      ['/usr/local/lib/frostdeploy/fd-db', '--grant-backup', 'les-mubles'],
      ['/usr/local/lib/frostdeploy/fd-db', '--grant-backup', 'shop'],
    ]);
  });

  it('без управляемых баз не зовёт fd-db вовсе', async () => {
    seedServer(db, 'srv-remote', false);
    const { executor, calls } = fakeExecutor();
    currentExecutor = executor;

    await provisionBackupAgent(db, 'srv-remote', resolvePrivateKey, S3);

    expect(calls.some((c) => c.args.some((a) => a.includes('fd-db')))).toBe(false);
  });
});

describe('resticRepositoryUrl', () => {
  it('matches the formula buildBackupConfigText embeds in RESTIC_REPOSITORY', () => {
    expect(resticRepositoryUrl(S3.endpoint, S3.bucket)).toBe(
      's3:https://s3.cloud.ru/fd-backups-srv-1/repo',
    );
  });

  it('trims a trailing slash off the endpoint', () => {
    expect(resticRepositoryUrl('https://s3.cloud.ru/', 'bucket')).toBe(
      's3:https://s3.cloud.ru/bucket/repo',
    );
  });
});

/**
 * QA F-21 (живой прогон 2026-08-29). Бэкапы включены и зелёные, снимок
 * реально создаётся — а дампа управляемой базы в нём нет: `PG_DATABASES`
 * писался ТОЛЬКО при провижининге сервера, то есть база, созданная после
 * настройки бэкапов, в конфиг агента не попадала никогда. Хуже того, в снимок
 * попадает `<slug>/shared/.env` — строка подключения с паролем сохранена, а
 * данные, к которым она ведёт, нет. Владелец узнаёт об этом при
 * восстановлении.
 *
 * Поэтому создание и удаление базы теперь сами дописывают ключ. Секция,
 * которую шлёт эта синхронизация, — ТОЛЬКО `[conf]`: пропущенная секция
 * оставляет свой файл нетронутым (контракт fd-backup-config), значит ни
 * S3-креды, ни пароль репозитория для этого вызова не нужны и не читаются.
 */
describe('syncServerPgDatabases (QA F-21)', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    getExecutorMock.mockClear();
  });

  /** Бэкапы «настроены» = у сервера есть пароль репозитория (то же, что видит isServerBackupConfigured). */
  function markConfigured(serverId: string): void {
    setEncryptedSetting(db, repoPasswordSettingKey(serverId), 'repo-pw');
  }

  it('молчит и не открывает SSH, когда бэкапы на сервере не настроены', async () => {
    seedServer(db, 'srv-remote', false);
    seedDatabaseRow(db, 'srv-remote', 'shop');
    const { executor, calls } = fakeExecutor();
    currentExecutor = executor;

    const result = await syncServerPgDatabases(db, 'srv-remote', resolvePrivateKey);

    expect(result.synced).toBe(false);
    expect(result.reason).toBe('not-configured');
    expect(calls).toHaveLength(0);
    expect(getExecutorMock).not.toHaveBeenCalled();
  });

  it('шлёт агенту ТОЛЬКО [conf] — без S3-кредов и без пароля репозитория', async () => {
    seedServer(db, 'srv-remote', false);
    markConfigured('srv-remote');
    seedDatabaseRow(db, 'srv-remote', 'shop');
    seedDatabaseRow(db, 'srv-remote', 'les-mubles');
    const { executor, calls } = fakeExecutor();
    currentExecutor = executor;

    const result = await syncServerPgDatabases(db, 'srv-remote', resolvePrivateKey);

    expect(result).toMatchObject({ synced: true, slugs: ['les-mubles', 'shop'] });
    // Первый вызов — сам конфиг; дальше по одному гранту на слаг (§6.23):
    // сказать агенту ИМЕНА баз мало, ему нужен ещё и доступ к содержимому,
    // раз он ходит в Postgres своей ролью, а не через root.
    expect(calls).toHaveLength(3);
    expect(calls[0]!.cmd).toBe('sudo');
    // Инстанс всегда `sites`: PG_DATABASES живёт в sites.conf, у platform
    // секции [conf] нет вовсе.
    expect(calls[0]!.args).toEqual(['/usr/local/lib/frostdeploy/fd-backup-config', 'sites']);
    const parsed = parseConfigText(calls[0]!.opts!.stdin!);
    expect(parsed.sectionOrder).toEqual(['conf']);
    expect(parsed.conf.SITES_ROOT).toBe(DEFAULT_SITES_ROOT);
    expect(parsed.conf.PG_DATABASES).toBe('les-mubles,shop');
    expect(calls[0]!.opts!.stdin).not.toContain('[env]');
    expect(calls[0]!.opts!.stdin).not.toContain('[password]');

    expect(calls.slice(1).map((c) => c.args)).toEqual([
      ['/usr/local/lib/frostdeploy/fd-db', '--grant-backup', 'les-mubles'],
      ['/usr/local/lib/frostdeploy/fd-db', '--grant-backup', 'shop'],
    ]);
    // Грант не несёт ни секретов, ни stdin: он только про членство роли.
    expect(calls[1]!.opts?.stdin).toBeUndefined();
  });

  it('провал гранта не проглатывается — иначе база снова тихо выпадет из снимка', async () => {
    seedServer(db, 'srv-remote', false);
    markConfigured('srv-remote');
    seedDatabaseRow(db, 'srv-remote', 'shop');
    const { executor, calls } = fakeExecutor();
    // Конфиг ушёл, грант упал: без членства pg_dump не сможет прочитать базу,
    // и снимок выйдет зелёным без неё — ровно BKP-F24. Последствие то же,
    // что у несинхронизированного списка, значит и обращение то же.
    executor.exec = async (cmd: string, args: string[], opts?: Record<string, unknown>) => {
      calls.push({ cmd, args, opts: opts as never });
      return args.includes('--grant-backup')
        ? { exitCode: 1, stdout: '', stderr: 'FATAL: role "fd-backup" does not exist' }
        : { exitCode: 0, stdout: '', stderr: '' };
    };
    currentExecutor = executor;

    await expect(syncServerPgDatabases(db, 'srv-remote', resolvePrivateKey)).rejects.toThrow(
      /grant-backup shop failed/,
    );
  });

  it('на панельном (локальном) сервере тоже пишет в sites, а не в platform', async () => {
    seedServer(db, 'srv-local', true);
    markConfigured('srv-local');
    seedDatabaseRow(db, 'srv-local', 'shop');
    const { executor, calls } = fakeExecutor();
    currentExecutor = executor;

    await syncServerPgDatabases(db, 'srv-local', resolvePrivateKey);
    expect(calls.map((c) => c.args[1])).toEqual(['sites', '--grant-backup']);
  });

  it('после удаления последней базы шлёт [conf] БЕЗ ключа — агент перестаёт дампить', async () => {
    seedServer(db, 'srv-remote', false);
    markConfigured('srv-remote');
    const { executor, calls } = fakeExecutor();
    currentExecutor = executor;

    const result = await syncServerPgDatabases(db, 'srv-remote', resolvePrivateKey);

    expect(result).toMatchObject({ synced: true, slugs: [] });
    // Пустой `PG_DATABASES=` хелпер отверг бы по форме, а секция целиком
    // заменяет файл — значит отсутствие ключа и ЕСТЬ «больше не дампить».
    expect(calls[0]!.opts!.stdin).not.toMatch(/^PG_DATABASES/m);
    expect(parseConfigText(calls[0]!.opts!.stdin!).conf.SITES_ROOT).toBe(DEFAULT_SITES_ROOT);
  });

  it('не считает базу в статусе creating/dropping — она либо ещё не существует, либо уже уходит', async () => {
    seedServer(db, 'srv-remote', false);
    markConfigured('srv-remote');
    seedDatabaseRow(db, 'srv-remote', 'shop', 'creating');
    const { executor, calls } = fakeExecutor();
    currentExecutor = executor;

    await syncServerPgDatabases(db, 'srv-remote', resolvePrivateKey);
    expect(calls[0]!.opts!.stdin).not.toMatch(/^PG_DATABASES/m);
  });

  it('бросает, когда хелпер отказал: вызывающий обязан суметь предупредить владельца', async () => {
    seedServer(db, 'srv-remote', false);
    markConfigured('srv-remote');
    const { executor } = fakeExecutor([
      { stdout: '', stderr: 'fd-backup-config: nope', exitCode: 1 },
    ]);
    currentExecutor = executor;

    await expect(syncServerPgDatabases(db, 'srv-remote', resolvePrivateKey)).rejects.toThrow(
      /fd-backup-config/,
    );
  });
});
