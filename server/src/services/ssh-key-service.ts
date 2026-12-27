import { eq } from 'drizzle-orm';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sshKeys } from '@fd/db';
import type { DbClient } from '@fd/db';
import { encrypt, decrypt } from '../lib/crypto.js';
import type { PrivateKeyResolver } from '../lib/executor/index.js';

const execFileAsync = promisify(execFile);

const encryptionKey = () => {
  const key = process.env.ENCRYPTION_KEY;
  if (!key) throw new Error('ENCRYPTION_KEY environment variable is not set');
  return key;
};

/** Previous key, present only while a rotation is in progress. */
const fallbackKeys = (): string[] =>
  process.env.ENCRYPTION_KEY_OLD ? [process.env.ENCRYPTION_KEY_OLD] : [];

/** PrivateKeyResolver for getExecutor(): decrypts the key from the DB */
export function makePrivateKeyResolver(db: DbClient): PrivateKeyResolver {
  return async (sshKeyId: string) => {
    const row = db.select().from(sshKeys).where(eq(sshKeys.id, sshKeyId)).get();
    if (!row) throw new Error(`SSH key ${sshKeyId} not found`);
    // Fallback keys included so a half-finished ENCRYPTION_KEY rotation cannot
    // strand a server: an unreadable SSH key here means no deploys at all.
    return decrypt(row.encryptedPrivateKey, encryptionKey(), fallbackKeys());
  };
}

/**
 * Generate a fresh ed25519 keypair for a new server. The private key is
 * encrypted at rest; the public key is what the bootstrap script installs
 * into authorized_keys on the target.
 */
export async function generateSshKey(db: DbClient, name: string) {
  const tmpPath = join(tmpdir(), `fd-keygen-${randomBytes(6).toString('hex')}`);
  try {
    await execFileAsync('ssh-keygen', [
      '-t',
      'ed25519',
      '-f',
      tmpPath,
      '-N',
      '',
      '-C',
      `frostdeploy-${name}`,
      '-q',
    ]);
    const privateKey = await fs.readFile(tmpPath, 'utf8');
    const publicKey = (await fs.readFile(`${tmpPath}.pub`, 'utf8')).trim();

    const row = db
      .insert(sshKeys)
      .values({
        name,
        encryptedPrivateKey: encrypt(privateKey, encryptionKey()),
        publicKey,
      })
      .returning()
      .get();

    return { id: row.id, publicKey };
  } finally {
    await fs.rm(tmpPath, { force: true });
    await fs.rm(`${tmpPath}.pub`, { force: true });
  }
}

export function deleteSshKey(db: DbClient, id: string): boolean {
  const result = db.delete(sshKeys).where(eq(sshKeys.id, id)).run();
  return result.changes > 0;
}
