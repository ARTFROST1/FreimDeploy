/**
 * Task П3 review fix M3: `reencrypt.ts` did not know about `github_apps`,
 * `projects.webhook_secret` (task П1), or `env_variables.encrypted_value` —
 * a key rotation would have silently left all three unreadable under the
 * new key. This exercises the real CLI entry point (`main()`, exported and
 * guarded by `isMainModule()` so importing it here does not also run it
 * against the real DATABASE_PATH — same pattern as `fd-snapshot.ts`'s
 * `runSnapshotCli`, see `fd-snapshot-cli.test.ts`) against a temp database
 * seeded with OLD-key ciphertext, and confirms every row is readable under
 * the NEW key alone afterwards.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { settings, sshKeys, githubApps, projects, servers, envVariables, databases } from '@fd/db';
import type { DbClient } from '@fd/db';
import { encrypt, decrypt, keyId } from '../../lib/crypto.js';
import { listAudit } from '../audit-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

const OLD_KEY = 'a'.repeat(64);
const NEW_KEY = 'b'.repeat(64);

let dir: string;
let dbPath: string;
let savedEnv: Record<string, string | undefined>;
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fd-reencrypt-'));
  dbPath = join(dir, 'data.db');
  savedEnv = {
    ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
    ENCRYPTION_KEY_OLD: process.env.ENCRYPTION_KEY_OLD,
    DATABASE_PATH: process.env.DATABASE_PATH,
  };
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  process.env.ENCRYPTION_KEY = savedEnv.ENCRYPTION_KEY;
  process.env.ENCRYPTION_KEY_OLD = savedEnv.ENCRYPTION_KEY_OLD;
  process.env.DATABASE_PATH = savedEnv.DATABASE_PATH;
  logSpy.mockRestore();
  errorSpy.mockRestore();
});

function seedDb(): void {
  const sqlite = new Database(dbPath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });

  db.insert(settings)
    .values({
      key: 'backup_passphrase',
      value: encrypt('platform-secret', OLD_KEY),
      isEncrypted: true,
    })
    .run();

  db.insert(sshKeys)
    .values({
      id: 'key1',
      name: 'deploy-key',
      publicKey: 'ssh-ed25519 AAAA...',
      encryptedPrivateKey: encrypt(
        '-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----',
        OLD_KEY,
      ),
    })
    .run();

  db.insert(githubApps)
    .values({
      id: 'app1',
      appId: 42,
      slug: 'frostdeploy-test',
      htmlUrl: 'https://github.com/apps/frostdeploy-test',
      clientId: 'client-id',
      clientSecretEnc: encrypt('client-secret-value', OLD_KEY),
      webhookSecretEnc: encrypt('webhook-secret-value', OLD_KEY),
      pemEnc: encrypt('pem-value', OLD_KEY),
      installationId: 777,
    })
    .run();

  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
  db.insert(projects)
    .values({
      id: 'p1',
      name: 'shop',
      serverId: 'local',
      repoUrl: 'https://github.com/acme/shop',
      branch: 'main',
      kind: 'static',
      baseDir: '/srv/frostdeploy/shop',
      serviceName: 'fd-shop',
      status: 'active',
      webhookSecret: encrypt('project-webhook-secret', OLD_KEY),
    })
    .run();
  // A project that never issued a webhook secret — must not trip up the
  // isNotNull filter or the loop.
  db.insert(projects)
    .values({
      id: 'p2',
      name: 'blog',
      serverId: 'local',
      repoUrl: 'https://github.com/acme/blog',
      branch: 'main',
      kind: 'static',
      baseDir: '/srv/frostdeploy/blog',
      serviceName: 'fd-blog',
      status: 'active',
    })
    .run();

  db.insert(envVariables)
    .values({
      id: 'env1',
      projectId: 'p1',
      key: 'API_TOKEN',
      encryptedValue: encrypt('super-secret-value', OLD_KEY),
      isSecret: true,
    })
    .run();

  // Task П6: the managed database's role password. A column the rotation does
  // not know about stops opening after the first key change — silently.
  db.insert(databases)
    .values({
      id: 'db1',
      projectId: 'p1',
      serverId: 'local',
      slug: 'shop',
      engine: 'postgres',
      dbName: 'fdb_shop',
      dbUser: 'fdb_shop',
      passwordEnc: encrypt('managed-db-password', OLD_KEY),
      status: 'ready',
    })
    .run();

  sqlite.close();
}

describe('reencrypt.ts main()', () => {
  it('converts settings, ssh_keys, github_apps, projects.webhook_secret, env_variables and databases to the new key', async () => {
    seedDb();

    process.env.ENCRYPTION_KEY = NEW_KEY;
    process.env.ENCRYPTION_KEY_OLD = OLD_KEY;
    process.env.DATABASE_PATH = dbPath;

    const { main } = await import('../../../scripts/reencrypt.js');
    await main();

    // No decrypt failures reported.
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('✘'));

    // Re-open fresh and decrypt EVERY row under the new key ALONE — no
    // fallback passed, proving the rotation actually rewrote them rather
    // than the old key still happening to work.
    const sqlite = new Database(dbPath);
    const db = drizzle(sqlite, { schema }) as unknown as DbClient;

    const settingRow = db
      .select()
      .from(settings)
      .where(eq(settings.key, 'backup_passphrase'))
      .get();
    expect(decrypt(settingRow!.value, NEW_KEY)).toBe('platform-secret');

    const sshRow = db.select().from(sshKeys).where(eq(sshKeys.id, 'key1')).get();
    expect(decrypt(sshRow!.encryptedPrivateKey, NEW_KEY)).toContain('fake');

    const appRow = db.select().from(githubApps).where(eq(githubApps.id, 'app1')).get();
    expect(decrypt(appRow!.clientSecretEnc, NEW_KEY)).toBe('client-secret-value');
    expect(decrypt(appRow!.webhookSecretEnc, NEW_KEY)).toBe('webhook-secret-value');
    expect(decrypt(appRow!.pemEnc, NEW_KEY)).toBe('pem-value');

    const projectRow = db.select().from(projects).where(eq(projects.id, 'p1')).get();
    expect(decrypt(projectRow!.webhookSecret!, NEW_KEY)).toBe('project-webhook-secret');
    // p2 never had a webhook secret — still doesn't, and the run didn't choke on it.
    const project2Row = db.select().from(projects).where(eq(projects.id, 'p2')).get();
    expect(project2Row!.webhookSecret).toBeNull();

    const envRow = db.select().from(envVariables).where(eq(envVariables.id, 'env1')).get();
    expect(decrypt(envRow!.encryptedValue, NEW_KEY)).toBe('super-secret-value');

    const dbRow = db.select().from(databases).where(eq(databases.id, 'db1')).get();
    expect(decrypt(dbRow!.passwordEnc, NEW_KEY)).toBe('managed-db-password');

    sqlite.close();
  });

  it('is idempotent: a second run makes no further changes (already current)', async () => {
    seedDb();
    process.env.ENCRYPTION_KEY = NEW_KEY;
    process.env.ENCRYPTION_KEY_OLD = OLD_KEY;
    process.env.DATABASE_PATH = dbPath;

    const { main } = await import('../../../scripts/reencrypt.js');
    await main();
    logSpy.mockClear();
    await main();

    const summary = logSpy.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .find((l: string) => l.includes('Converted'));
    expect(summary).toContain('Converted: 0');
  });

  /**
   * QA F-26. This tool rewrites every secret the panel holds; «после какой-то
   * ночи ничего не расшифровывается» is a real incident whose first question is
   * «а ключ меняли, и когда» — and the answer used to live only in the process
   * log of a run nobody kept.
   */
  describe('audit trail', () => {
    function openDb() {
      const sqlite = new Database(dbPath);
      return {
        db: drizzle(sqlite, { schema }) as unknown as DbClient,
        close: () => sqlite.close(),
      };
    }

    it('records a completed rotation with the key id, and no secret', async () => {
      seedDb();
      process.env.ENCRYPTION_KEY = NEW_KEY;
      process.env.ENCRYPTION_KEY_OLD = OLD_KEY;
      process.env.DATABASE_PATH = dbPath;

      const { main } = await import('../../../scripts/reencrypt.js');
      await main();

      const { db, close } = openDb();
      const [entry] = listAudit(db, { event: 'secrets.reencrypted' });
      expect(entry).toBeDefined();
      // No session behind a shell tool — the actor says so instead of borrowing
      // an account name.
      expect(entry!.username).toMatch(/^cli@/);
      expect(entry!.details).toMatchObject({ keyId: keyId(NEW_KEY), failed: 0 });
      expect(entry!.details!.converted).toBeGreaterThan(0);
      // The key itself, and everything it seals, stays out of the row.
      const serialised = JSON.stringify(entry);
      expect(serialised).not.toContain(NEW_KEY);
      expect(serialised).not.toContain(OLD_KEY);
      expect(serialised).not.toContain('super-secret-value');
      close();
    });

    it('writes nothing for a dry run or a run that changed nothing', async () => {
      seedDb();
      process.env.ENCRYPTION_KEY = NEW_KEY;
      process.env.ENCRYPTION_KEY_OLD = OLD_KEY;
      process.env.DATABASE_PATH = dbPath;

      const { main } = await import('../../../scripts/reencrypt.js');
      const savedArgv = process.argv;
      process.argv = ['node', 'reencrypt.js', '--dry-run'];
      try {
        await main();
      } finally {
        process.argv = savedArgv;
      }

      {
        const { db, close } = openDb();
        expect(listAudit(db, { event: 'secrets.reencrypted' })).toHaveLength(0);
        close();
      }

      // Real run: one row. Second real run converts nothing, so still one row —
      // a no-op is not an event.
      await main();
      await main();
      const { db, close } = openDb();
      expect(listAudit(db, { event: 'secrets.reencrypted' })).toHaveLength(1);
      close();
    });
  });
});
