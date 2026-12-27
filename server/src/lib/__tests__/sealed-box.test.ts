import { describe, it, expect } from 'vitest';
import { generateSealKeypair, seal, unseal } from '../sealed-box.js';

/**
 * Stage 8, task 1 (docs/superpowers/plans/2026-08-16-backups-stage8-second-arm.md;
 * spec §8.1): the sealed-box primitive that puts a recoverable copy of the
 * repository password INTO the bucket it unlocks — decryptable offline with
 * the owner's private key, never by the panel or the server.
 */

describe('sealed-box (FDSEAL1)', () => {
  it('round-trips arbitrary bytes', () => {
    const { publicKeyHex, privateKeyHex } = generateSealKeypair();
    const secret = Buffer.from('correct-horse-battery-staple-32b');
    const blob = seal(secret, publicKeyHex);
    expect(unseal(blob, privateKeyHex).equals(secret)).toBe(true);
  });

  it('produces a fresh ephemeral key every time (no two blobs alike)', () => {
    const { publicKeyHex } = generateSealKeypair();
    const secret = Buffer.from('same-secret');
    expect(seal(secret, publicKeyHex).equals(seal(secret, publicKeyHex))).toBe(false);
  });

  it('starts with the FDSEAL1 magic', () => {
    const { publicKeyHex } = generateSealKeypair();
    const blob = seal(Buffer.from('x'), publicKeyHex);
    expect(blob.subarray(0, 7).toString()).toBe('FDSEAL1');
  });

  it('rejects a blob decrypted with the wrong private key', () => {
    const alice = generateSealKeypair();
    const mallory = generateSealKeypair();
    const blob = seal(Buffer.from('secret'), alice.publicKeyHex);
    expect(() => unseal(blob, mallory.privateKeyHex)).toThrow();
  });

  it('rejects tampering with any region of the blob', () => {
    const { publicKeyHex, privateKeyHex } = generateSealKeypair();
    const blob = seal(Buffer.from('secret-material-here'), publicKeyHex);
    // Flip one byte in the ephemeral key, the iv, the tag, and the ciphertext.
    for (const offset of [10, 7 + 32 + 3, 7 + 32 + 12 + 5, blob.length - 1]) {
      const bad = Buffer.from(blob);
      bad[offset] = bad[offset]! ^ 0xff;
      expect(() => unseal(bad, privateKeyHex)).toThrow();
    }
  });

  it('rejects a non-FDSEAL1 blob and a malformed public key', () => {
    const { publicKeyHex, privateKeyHex } = generateSealKeypair();
    expect(() => unseal(Buffer.from('not a sealed blob at all'), privateKeyHex)).toThrow(/FDSEAL1/);
    expect(() => seal(Buffer.from('x'), 'zz'.repeat(32))).toThrow();
    expect(() => seal(Buffer.from('x'), publicKeyHex.slice(0, 10))).toThrow();
  });

  it('keys are 64 lowercase hex chars (32 raw bytes)', () => {
    const { publicKeyHex, privateKeyHex } = generateSealKeypair();
    expect(publicKeyHex).toMatch(/^[0-9a-f]{64}$/);
    expect(privateKeyHex).toMatch(/^[0-9a-f]{64}$/);
  });
});
