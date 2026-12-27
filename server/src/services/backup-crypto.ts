import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/**
 * Backup-at-rest encryption under a passphrase, not under the panel's
 * ENCRYPTION_KEY.
 *
 * WHAT THIS ACTUALLY PROTECTS — stated carefully, because an earlier version of
 * this comment claimed more than the design delivers.
 *
 *  Protects against: someone who has ONLY the bucket. That is the realistic
 *  case — leaked S3 credentials, a bucket left public, a compromised storage
 *  provider, a stolen offsite copy. The blob is useless to all of them, and the
 *  passphrase never travels with it.
 *
 *  Does NOT protect against: someone who has the panel host. The passphrase is
 *  stored in `settings.backup_passphrase`, encrypted under ENCRYPTION_KEY, so
 *  whoever holds the host and that key can decrypt the passphrase and then the
 *  backup. It has to be stored somewhere for scheduled backups to run
 *  unattended; the previous claim that host + ENCRYPTION_KEY was insufficient
 *  was simply wrong.
 *
 * THE RECOVERY TRAP, which matters more than the threat model: the only copy of
 * the passphrase lives inside the database being backed up. Lose the host and
 * you have an encrypted backup whose key you cannot reach. The operator MUST
 * keep a copy in a password manager — see docs/runbooks/08-secrets.md. The UI
 * says so at the point where the passphrase is set.
 *
 * Format (single binary blob):
 *   magic "FDBK1" | salt(16) | iv(12) | authTag(16) | gzip(ciphertext)
 * Key = scrypt(passphrase, salt, 32).
 *
 * Compression is async on purpose: gzipSync on a 1 GB database blocks the event
 * loop for ~30 seconds, during which the panel answers nothing. The format is
 * unchanged — same magic, same scrypt parameters, same GCM layout.
 */
// rename-frozen: these five bytes are the first thing every already-written
// backup blob carries. Change them and every existing offsite copy stops being
// recognised — restore and fd-unseal reject the file the operator kept for
// exactly this day.
const MAGIC = Buffer.from('FDBK1');
const MAGIC2 = Buffer.from('FDBK2');
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const LEGACY_SCRYPT = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
// OWASP's current baseline for scrypt is N=2^17, r=8, p=1. The backup path is
// infrequent and deliberately pays this cost to resist an offline bucket leak.
const SCRYPT = { N: 131_072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 } as const;

async function encryptEnvelope(
  magic: Buffer,
  plaintext: Buffer,
  passphrase: string,
): Promise<Buffer> {
  const salt = randomBytes(SALT_LEN);
  const iv = randomBytes(IV_LEN);
  const key = scryptSync(passphrase, salt, 32, SCRYPT);
  const compressed = await gzipAsync(plaintext);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([magic, salt, iv, tag, ciphertext]);
}

async function decryptEnvelope(blob: Buffer, passphrase: string): Promise<Buffer> {
  let off = MAGIC.length; // both magics are 5 bytes
  const salt = blob.subarray(off, (off += SALT_LEN));
  const iv = blob.subarray(off, (off += IV_LEN));
  const tag = blob.subarray(off, (off += TAG_LEN));
  const ciphertext = blob.subarray(off);
  let compressed: Buffer | null = null;
  // Same five-byte magic is retained for recovery compatibility. New blobs use
  // the stronger parameters; an authenticated GCM failure falls back once to
  // the historical KDF so every already-written off-site copy remains usable.
  for (const params of [SCRYPT, LEGACY_SCRYPT]) {
    const key = scryptSync(passphrase, salt, 32, params);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    try {
      compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      break;
    } catch {
      compressed = null;
    }
  }
  if (!compressed) throw new Error('Decryption failed — wrong passphrase or corrupted backup');
  return gunzipAsync(compressed);
}

export async function encryptBackup(plaintext: Buffer, passphrase: string): Promise<Buffer> {
  return encryptEnvelope(MAGIC, plaintext, passphrase);
}

export async function decryptBackup(blob: Buffer, passphrase: string): Promise<Buffer> {
  if (!blob.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('Not a FrostDeploy backup (bad magic header)');
  }
  return decryptEnvelope(blob, passphrase);
}

// ─── FDBK2: multi-file container (stage 8, task 2 — spec §11) ──────────────
//
// Same envelope, different magic; the payload is a container so the SECOND
// arm can carry the whole platform core (data.db + portal.db + both env
// files) as one self-contained blob, decryptable offline by fd-unseal.
//
// Container layout (before gzip+encrypt):
//   4 bytes BE   header length H
//   H bytes      JSON: [{ "name": "data.db", "bytes": 123 }, ...]
//   rest         file contents, concatenated in index order

export interface CoreFile {
  name: string;
  data: Buffer;
}

/** Flat names only: the offline tool writes files BY NAME into --out, so a
 *  name with a separator or traversal is an attack, not a file. */
const CORE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function packCoreContainer(files: CoreFile[]): Buffer {
  for (const f of files) {
    if (!CORE_NAME_RE.test(f.name)) throw new Error(`invalid container file name: ${f.name}`);
  }
  const header = Buffer.from(
    JSON.stringify(files.map((f) => ({ name: f.name, bytes: f.data.length }))),
  );
  const len = Buffer.alloc(4);
  len.writeUInt32BE(header.length);
  return Buffer.concat([len, header, ...files.map((f) => f.data)]);
}

export function unpackCoreContainer(buf: Buffer): CoreFile[] {
  if (buf.length < 4) throw new Error('container truncated');
  const headerLen = buf.readUInt32BE(0);
  if (4 + headerLen > buf.length) throw new Error('container truncated');
  const header = JSON.parse(buf.subarray(4, 4 + headerLen).toString()) as Array<{
    name: string;
    bytes: number;
  }>;
  const files: CoreFile[] = [];
  let off = 4 + headerLen;
  for (const entry of header) {
    if (!CORE_NAME_RE.test(entry.name)) {
      throw new Error(`invalid container file name: ${entry.name}`);
    }
    if (!Number.isInteger(entry.bytes) || entry.bytes < 0 || off + entry.bytes > buf.length) {
      throw new Error('container truncated or index inconsistent');
    }
    files.push({ name: entry.name, data: buf.subarray(off, off + entry.bytes) });
    off += entry.bytes;
  }
  if (off !== buf.length) throw new Error('container has trailing bytes the index does not claim');
  return files;
}

export async function encryptCoreBackup(files: CoreFile[], passphrase: string): Promise<Buffer> {
  return encryptEnvelope(MAGIC2, packCoreContainer(files), passphrase);
}

/** Opens either format: FDBK1 reads as a single `data.db`, FDBK2 unpacks. */
export async function decryptAnyBackup(
  blob: Buffer,
  passphrase: string,
): Promise<{ format: 'FDBK1' | 'FDBK2'; files: CoreFile[] }> {
  if (blob.subarray(0, MAGIC.length).equals(MAGIC)) {
    return {
      format: 'FDBK1',
      files: [{ name: 'data.db', data: await decryptEnvelope(blob, passphrase) }],
    };
  }
  if (blob.subarray(0, MAGIC2.length).equals(MAGIC2)) {
    return { format: 'FDBK2', files: unpackCoreContainer(await decryptEnvelope(blob, passphrase)) };
  }
  throw new Error('Not a FrostDeploy backup (bad magic header)');
}
