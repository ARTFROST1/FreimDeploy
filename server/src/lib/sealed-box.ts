import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';

/**
 * Sealed box: asymmetric one-way encryption to the OWNER's public key
 * (stage 8, task 1 — docs/superpowers/plans/2026-08-16-backups-stage8-second-arm.md;
 * spec §8.1). The panel seals the restic repository password (and the FDBK
 * passphrase) and uploads the blob into the very bucket those secrets unlock:
 * lose the host, download `meta/*.sealed`, unseal OFFLINE with the private
 * key from the password manager — the recovery trap is closed structurally.
 * The panel only ever holds the PUBLIC key; nothing on any server can open
 * what it sealed.
 *
 * ─── Byte format (so a 30-line script can decrypt it — spec §8.1) ─────────
 *
 *   "FDSEAL1"          7 bytes ASCII magic
 *   ephemeral pub     32 bytes  raw X25519 public key, generated per seal
 *   iv                12 bytes
 *   auth tag          16 bytes
 *   ciphertext        rest      AES-256-GCM
 *
 *   key = HKDF-SHA256(ikm = X25519(ephemeralPriv, recipientPub),
 *                     salt = ephemeral pub (32B), info = "fd-seal-v1", len = 32)
 *
 * To decrypt: X25519(recipientPriv, ephemeralPub) gives the same shared
 * secret; derive the key identically; AES-256-GCM open with iv + tag.
 *
 * Raw-key hex in/out (64 hex chars = 32 bytes) rather than PEM: these keys
 * live in a password manager and get typed/pasted by a human mid-incident —
 * a single hex line survives that; a multi-line PEM block often does not.
 */

const MAGIC = Buffer.from('FDSEAL1');
const KEY_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;
const HKDF_INFO = 'fd-seal-v1';

// RFC 8410 DER prefixes for raw X25519 keys — node:crypto only imports
// SPKI/PKCS8, so the 32 raw bytes are wrapped in the fixed DER header.
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

function parseHex32(hex: string, what: string): Buffer {
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error(`${what} must be 64 lowercase hex characters (32 bytes)`);
  }
  return Buffer.from(hex, 'hex');
}

function publicKeyFromRaw(raw: Buffer) {
  return createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

function privateKeyFromRaw(raw: Buffer) {
  return createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, raw]),
    format: 'der',
    type: 'pkcs8',
  });
}

/** Generates an owner keypair. The private key must never reach the panel —
 *  this function exists for the OFFLINE `fd-unseal --gen-key` CLI. */
export function generateSealKeypair(): { publicKeyHex: string; privateKeyHex: string } {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(SPKI_PREFIX.length);
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(PKCS8_PREFIX.length);
  return { publicKeyHex: pub.toString('hex'), privateKeyHex: priv.toString('hex') };
}

function deriveKey(sharedSecret: Buffer, ephemeralPub: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', sharedSecret, ephemeralPub, HKDF_INFO, KEY_LEN));
}

export function seal(plaintext: Buffer, recipientPublicKeyHex: string): Buffer {
  const recipientRaw = parseHex32(recipientPublicKeyHex, 'public key');
  const recipient = publicKeyFromRaw(recipientRaw);

  const eph = generateKeyPairSync('x25519');
  const ephPub = eph.publicKey.export({ format: 'der', type: 'spki' }).subarray(SPKI_PREFIX.length);
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: recipient });
  const key = deriveKey(Buffer.from(shared), Buffer.from(ephPub));

  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return Buffer.concat([MAGIC, ephPub, iv, tag, ciphertext]);
}

export function unseal(blob: Buffer, privateKeyHex: string): Buffer {
  if (
    blob.length < MAGIC.length + KEY_LEN + IV_LEN + TAG_LEN ||
    !blob.subarray(0, MAGIC.length).equals(MAGIC)
  ) {
    throw new Error('Not an FDSEAL1 sealed blob');
  }
  const privRaw = parseHex32(privateKeyHex, 'private key');
  let off = MAGIC.length;
  const ephPub = blob.subarray(off, (off += KEY_LEN));
  const iv = blob.subarray(off, (off += IV_LEN));
  const tag = blob.subarray(off, (off += TAG_LEN));
  const ciphertext = blob.subarray(off);

  const shared = diffieHellman({
    privateKey: privateKeyFromRaw(privRaw),
    publicKey: publicKeyFromRaw(Buffer.from(ephPub)),
  });
  const key = deriveKey(Buffer.from(shared), Buffer.from(ephPub));

  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('Unseal failed — wrong private key or corrupted blob');
  }
}
