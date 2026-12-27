import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import { setSetting, setEncryptedSetting } from '../settings-service.js';
import { repoPasswordSettingKey, s3CredsSettingKey } from '../backup-provision.js';
import { generateSealKeypair, unseal } from '../../lib/sealed-box.js';
import {
  OWNER_PUBLIC_KEY_SETTING_KEY,
  SEALED_REPO_PASSWORD_KEY,
  sealServerRepoPassword,
  sealAllPasswords,
} from '../backup-seal.js';

/**
 * Stage 8, task 3 (docs/superpowers/plans/2026-08-16-backups-stage8-second-arm.md;
 * spec §8.1/§8.3): sealed password copies uploaded into the buckets.
 */

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

const CREDS = {
  endpoint: 'https://s3.cloud.ru',
  region: 'ru-central-1',
  bucket: 'fd-backups-srv-1',
  accessKey: 'tenant:key',
  secretKey: 'SK',
};

let db: DbClient;
let uploads: { url: string; method: string; body: Buffer }[];

const fetchImpl = async (req: Request): Promise<Response> => {
  uploads.push({
    url: req.url,
    method: req.method,
    body: Buffer.from(await req.arrayBuffer()),
  });
  return new Response('', { status: 200 });
};

beforeEach(() => {
  db = makeDb();
  uploads = [];
  db.insert(servers).values({ id: 'srv-1', name: 'srv-1', host: '203.0.113.1' }).run();
});

function configureServer(): void {
  setEncryptedSetting(db, repoPasswordSettingKey('srv-1'), 'repo-password-xyz');
  setEncryptedSetting(db, s3CredsSettingKey('srv-1'), JSON.stringify(CREDS));
}

describe('sealServerRepoPassword', () => {
  it('uploads an FDSEAL1 blob the owner private key can open back to the password', async () => {
    const owner = generateSealKeypair();
    setSetting(db, OWNER_PUBLIC_KEY_SETTING_KEY, owner.publicKeyHex);
    configureServer();

    await sealServerRepoPassword(db, 'srv-1', fetchImpl);

    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.method).toBe('PUT');
    expect(uploads[0]!.url).toBe(
      `https://s3.cloud.ru/fd-backups-srv-1/${SEALED_REPO_PASSWORD_KEY}`,
    );
    const opened = unseal(uploads[0]!.body, owner.privateKeyHex);
    expect(opened.toString()).toBe('repo-password-xyz');
  });

  it('refuses without an owner key / without provisioning, with a precise reason', async () => {
    configureServer();
    await expect(sealServerRepoPassword(db, 'srv-1', fetchImpl)).rejects.toThrow(
      /owner public key/,
    );

    setSetting(db, OWNER_PUBLIC_KEY_SETTING_KEY, generateSealKeypair().publicKeyHex);
    db.insert(servers).values({ id: 'srv-2', name: 'srv-2', host: '203.0.113.2' }).run();
    await expect(sealServerRepoPassword(db, 'srv-2', fetchImpl)).rejects.toThrow(
      /no repository password/,
    );
  });
});

describe('sealAllPasswords', () => {
  it('seals configured servers, reports unconfigured ones and a missing panel bucket', async () => {
    const owner = generateSealKeypair();
    setSetting(db, OWNER_PUBLIC_KEY_SETTING_KEY, owner.publicKeyHex);
    configureServer();
    db.insert(servers).values({ id: 'srv-bare', name: 'bare', host: '203.0.113.3' }).run();

    const report = await sealAllPasswords(db, fetchImpl);

    expect(report.sealed).toEqual(['srv-1']);
    expect(report.skipped).toEqual(
      expect.arrayContaining([
        { target: 'srv-bare', reason: 'backup not provisioned' },
        expect.objectContaining({ target: 'panel-passphrase' }),
      ]),
    );
    expect(uploads).toHaveLength(1);
  });

  it('short-circuits entirely without an owner key', async () => {
    configureServer();
    const report = await sealAllPasswords(db, fetchImpl);
    expect(report.sealed).toEqual([]);
    expect(report.skipped).toEqual([
      { target: 'all', reason: 'owner public key is not configured' },
    ]);
    expect(uploads).toHaveLength(0);
  });

  it('one failing bucket does not stop the others', async () => {
    const owner = generateSealKeypair();
    setSetting(db, OWNER_PUBLIC_KEY_SETTING_KEY, owner.publicKeyHex);
    configureServer();
    db.insert(servers).values({ id: 'srv-2', name: 'srv-2', host: '203.0.113.2' }).run();
    setEncryptedSetting(db, repoPasswordSettingKey('srv-2'), 'pw2');
    setEncryptedSetting(db, s3CredsSettingKey('srv-2'), JSON.stringify({ ...CREDS, bucket: 'b2' }));

    const failFirst = vi
      .fn<typeof fetchImpl>()
      .mockImplementationOnce(async () => new Response('boom', { status: 500 }))
      .mockImplementation(fetchImpl);

    const report = await sealAllPasswords(db, failFirst);
    expect(report.sealed).toHaveLength(1);
    expect(report.skipped.some((s) => /500/.test(s.reason))).toBe(true);
  });
});
