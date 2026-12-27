import { describe, it, expect } from 'vitest';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import {
  generateApiKey,
  hashApiKey,
  verifyApiKey,
  encrypt,
  decrypt,
  keyId,
  isLegacyCiphertext,
  ciphertextKeyId,
} from '../crypto.js';

describe('generateApiKey', () => {
  it('returns a 64-char hex string (32 random bytes)', () => {
    const key = generateApiKey();
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });

  it('never repeats across calls', () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(a).not.toBe(b);
  });
});

describe('hashApiKey / verifyApiKey', () => {
  it('a key verifies against its own hash', () => {
    const key = generateApiKey();
    const hash = hashApiKey(key);
    expect(verifyApiKey(key, hash)).toBe(true);
  });

  it('a different key does not verify', () => {
    const hash = hashApiKey(generateApiKey());
    expect(verifyApiKey(generateApiKey(), hash)).toBe(false);
  });

  it('hashApiKey is deterministic (same key -> same hash)', () => {
    const key = generateApiKey();
    expect(hashApiKey(key)).toBe(hashApiKey(key));
  });
});

/**
 * The versioned ciphertext envelope and key rotation.
 *
 * The property that matters most is the second block: an INTERRUPTED rotation
 * must leave every value readable. Without it rotation is unusable — which is why
 * it was never offered while the format carried no key id.
 */
describe('encrypt / decrypt — envelope format', () => {
  const KEY_A = 'a'.repeat(64);
  const KEY_B = 'b'.repeat(64);

  it('round-trips and emits the versioned envelope with a key id', () => {
    const sealed = encrypt('ghp_realtoken', KEY_A);
    const parts = sealed.split('.');

    expect(parts).toHaveLength(5);
    expect(parts[0]).toBe('v1');
    expect(parts[1]).toBe(keyId(KEY_A));
    expect(decrypt(sealed, KEY_A)).toBe('ghp_realtoken');
  });

  it('never puts key material in the key id', () => {
    const kid = keyId(KEY_A);
    expect(kid).toMatch(/^[0-9a-f]{8}$/);
    expect(KEY_A).not.toContain(kid);
  });

  it('gives different keys different ids, and the same key a stable one', () => {
    expect(keyId(KEY_A)).not.toBe(keyId(KEY_B));
    expect(keyId(KEY_A)).toBe(keyId(KEY_A));
  });

  it('refuses a wrong key rather than returning garbage', () => {
    const sealed = encrypt('secret', KEY_A);
    expect(() => decrypt(sealed, KEY_B)).toThrow(/key id/);
  });

  it("names the missing key id, so 'wrong key' is distinguishable from corruption", () => {
    const sealed = encrypt('secret', KEY_A);
    expect(() => decrypt(sealed, KEY_B)).toThrow(new RegExp(keyId(KEY_A)));
  });

  it('rejects a malformed envelope', () => {
    expect(() => decrypt('not-a-ciphertext', KEY_A)).toThrow(/Invalid encrypted format/);
  });
});

describe('decrypt — backward compatibility with pre-versioning values', () => {
  const KEY_A = 'a'.repeat(64);

  /** The old `iv.ct.tag` layout, reproduced exactly. */
  function legacyEncrypt(plaintext: string, key: string): string {
    const derived = createHash('sha256').update(key).digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', derived, iv);
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return `${iv.toString('base64')}.${ct.toString('base64')}.${cipher.getAuthTag().toString('base64')}`;
  }

  it('still reads a legacy value — existing installs must not break on upgrade', () => {
    const legacy = legacyEncrypt('ssh-private-key-body', KEY_A);
    expect(isLegacyCiphertext(legacy)).toBe(true);
    expect(ciphertextKeyId(legacy)).toBeNull();
    expect(decrypt(legacy, KEY_A)).toBe('ssh-private-key-body');
  });

  it('reads a legacy value with a fallback key when the current one is wrong', () => {
    // Legacy values carry no key id, so the only way to identify the right key is
    // to try each — this is what lets a rotation convert them at all.
    const legacy = legacyEncrypt('token', 'old-key-'.repeat(4));
    expect(decrypt(legacy, KEY_A, ['old-key-'.repeat(4)])).toBe('token');
  });
});

describe('decrypt — an interrupted rotation stays readable', () => {
  const OLD = 'old'.repeat(20);
  const NEW = 'new'.repeat(20);

  it('opens BOTH generations while the old key is still available', () => {
    // Exactly the half-converted state a killed `reencrypt` run leaves behind.
    const notYetConverted = encrypt('pat-on-old-key', OLD);
    const alreadyConverted = encrypt('pat-on-new-key', NEW);

    expect(decrypt(notYetConverted, NEW, [OLD])).toBe('pat-on-old-key');
    expect(decrypt(alreadyConverted, NEW, [OLD])).toBe('pat-on-new-key');
  });

  it('the unconverted half becomes unreadable once the old key is dropped', () => {
    // Why the CLI refuses to declare success while any value failed, and tells
    // the operator to keep ENCRYPTION_KEY_OLD.
    const notYetConverted = encrypt('pat-on-old-key', OLD);
    expect(() => decrypt(notYetConverted, NEW)).toThrow(/key id/);
  });

  it('lets a re-run skip values already on the current key', () => {
    const converted = encrypt('x', NEW);
    expect(ciphertextKeyId(converted)).toBe(keyId(NEW));
  });
});
