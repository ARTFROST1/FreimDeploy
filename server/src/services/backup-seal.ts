import { AwsClient } from 'aws4fetch';
import type { DbClient } from '@fd/db';
import { servers } from '@fd/db';
import { seal } from '../lib/sealed-box.js';
import { getSetting, getDecryptedSetting } from './settings-service.js';
import {
  getServerS3Creds,
  isServerBackupConfigured,
  repoPasswordSettingKey,
  type S3ProvisionCreds,
} from './backup-provision.js';
import { getBackupConfig } from './s3-backup-service.js';

/**
 * Sealed password copies IN the buckets they unlock (stage 8, task 3 —
 * docs/superpowers/plans/2026-08-16-backups-stage8-second-arm.md; spec §8.1,
 * §8.3). The recovery trap — "the only copy of the password lives inside the
 * database it encrypts" — is closed structurally: lose the panel host, list
 * the bucket, download `meta/*.sealed`, unseal OFFLINE with the owner's
 * private key (`fd-unseal`), open the repository / the FDBK blob.
 *
 * The panel stores only the owner's PUBLIC key (`backup_owner_public_key`,
 * plaintext — it is not a secret); the private half exists solely in the
 * owner's password manager, generated offline by `fd-unseal --gen-key`.
 */

export const OWNER_PUBLIC_KEY_SETTING_KEY = 'backup_owner_public_key';

/** Object keys inside the buckets. Under `meta/`, NOT `repo/` — restic must
 *  never see them (`restic check` walks `repo/`, spec §6.1). */
export const SEALED_REPO_PASSWORD_KEY = 'meta/repo-password.sealed';
export const SEALED_PASSPHRASE_KEY = 'meta/backup-passphrase.sealed';

export type FetchLike = (input: Request) => Promise<Response>;

/** PUT one object with the given S3 credentials (aws4fetch SigV4, path-style). */
export async function uploadSealed(
  creds: S3ProvisionCreds,
  objectKey: string,
  body: Buffer,
  fetchImpl?: FetchLike,
): Promise<void> {
  const client = new AwsClient({
    accessKeyId: creds.accessKey,
    secretAccessKey: creds.secretKey,
    region: creds.region,
    service: 's3',
  });
  const url = `${creds.endpoint.replace(/\/$/, '')}/${creds.bucket}/${objectKey}`;
  // A Buffer IS a valid fetch body at runtime (undici accepts any
  // ArrayBufferView), but TypeScript 5.7's ArrayBuffer generics make
  // `Uint8Array<ArrayBufferLike>` unassignable to `BodyInit`'s
  // `ArrayBufferView<ArrayBuffer>` — a typing artefact, not a real mismatch.
  // The cast is narrow and local; the bytes are passed through untouched.
  const signed = await client.sign(url, {
    method: 'PUT',
    body: body as unknown as RequestInit['body'],
  });
  const res = await (fetchImpl ?? fetch)(signed);
  if (!res.ok) {
    throw new Error(`S3 PUT ${objectKey}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  }
}

export function getOwnerPublicKey(db: DbClient): string | null {
  return getSetting(db, OWNER_PUBLIC_KEY_SETTING_KEY);
}

/**
 * Seals one server's restic repository password into its own bucket.
 * Throws with a precise reason when preconditions are missing — callers
 * decide whether that is fatal (the explicit POST route) or a logged skip
 * (the provisioning hook and sealAllPasswords).
 */
export async function sealServerRepoPassword(
  db: DbClient,
  serverId: string,
  fetchImpl?: FetchLike,
): Promise<void> {
  const publicKey = getOwnerPublicKey(db);
  if (!publicKey) throw new Error('owner public key is not configured');
  const password = getDecryptedSetting(db, repoPasswordSettingKey(serverId));
  if (!password) throw new Error('no repository password stored for this server');
  const creds = getServerS3Creds(db, serverId);
  if (!creds) throw new Error('no S3 credentials stored for this server');

  await uploadSealed(
    creds,
    SEALED_REPO_PASSWORD_KEY,
    seal(Buffer.from(password), publicKey),
    fetchImpl,
  );
}

/** Seals the FDBK passphrase into the panel's offsite-copy bucket. */
export async function sealPanelPassphrase(db: DbClient, fetchImpl?: FetchLike): Promise<void> {
  const publicKey = getOwnerPublicKey(db);
  if (!publicKey) throw new Error('owner public key is not configured');
  const cfg = getBackupConfig(db);
  if (!cfg) throw new Error('offsite (S3) backup is not configured');

  await uploadSealed(
    {
      endpoint: cfg.endpoint,
      region: cfg.region,
      bucket: cfg.bucket,
      accessKey: cfg.accessKey,
      secretKey: cfg.secretKey,
    },
    SEALED_PASSPHRASE_KEY,
    seal(Buffer.from(cfg.passphrase), publicKey),
    fetchImpl,
  );
}

export interface SealReport {
  sealed: string[];
  skipped: { target: string; reason: string }[];
}

/**
 * (Re)seals every password the panel holds: each configured server's repo
 * password into that server's bucket, and the FDBK passphrase into the
 * panel's offsite bucket. Per-target failures are collected, never thrown —
 * one unreachable bucket must not stop the rest from being sealed.
 */
export async function sealAllPasswords(db: DbClient, fetchImpl?: FetchLike): Promise<SealReport> {
  const report: SealReport = { sealed: [], skipped: [] };
  if (!getOwnerPublicKey(db)) {
    report.skipped.push({ target: 'all', reason: 'owner public key is not configured' });
    return report;
  }

  for (const server of db.select().from(servers).all()) {
    if (!isServerBackupConfigured(db, server.id)) {
      report.skipped.push({ target: server.id, reason: 'backup not provisioned' });
      continue;
    }
    try {
      await sealServerRepoPassword(db, server.id, fetchImpl);
      report.sealed.push(server.id);
    } catch (err) {
      report.skipped.push({
        target: server.id,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  try {
    await sealPanelPassphrase(db, fetchImpl);
    report.sealed.push('panel-passphrase');
  } catch (err) {
    report.skipped.push({
      target: 'panel-passphrase',
      reason: err instanceof Error ? err.message : String(err),
    });
  }

  return report;
}
