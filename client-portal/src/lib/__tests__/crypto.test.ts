import { describe, it, expect } from 'vitest';
import { hashPassword, verifyPassword, DUMMY_PASSWORD_HASH, encrypt, decrypt } from '../crypto.js';

describe('hashPassword / verifyPassword', () => {
  it('a password verifies against its own hash', async () => {
    const hash = await hashPassword('correct horse battery staple');
    expect(await verifyPassword('correct horse battery staple', hash)).toBe(true);
  });

  it('the wrong password does not verify', async () => {
    const hash = await hashPassword('correct horse battery staple');
    expect(await verifyPassword('wrong', hash)).toBe(false);
  });

  it('re-hashing the same password gives a different (salted) hash', async () => {
    const a = await hashPassword('correct horse battery staple');
    const b = await hashPassword('correct horse battery staple');
    expect(a).not.toBe(b);
  });

  it('a malformed stored hash is rejected rather than throwing', async () => {
    expect(await verifyPassword('anything', '')).toBe(false);
    expect(await verifyPassword('anything', 'no-colon-here')).toBe(false);
  });
});

describe('DUMMY_PASSWORD_HASH', () => {
  // The dummy hash exists so routes/auth.ts can run the FULL scrypt derivation
  // for an unknown email — if it were rejected early by the format check, the
  // timing oracle the fix removes would come straight back.
  it('is structurally valid (so verifyPassword actually derives) but matches nothing', async () => {
    expect(DUMMY_PASSWORD_HASH.split(':')).toHaveLength(2);
    expect(await verifyPassword('', DUMMY_PASSWORD_HASH)).toBe(false);
    expect(await verifyPassword('correct horse battery staple', DUMMY_PASSWORD_HASH)).toBe(false);
  });

  it('costs about as much as verifying a real hash (no early-out path)', async () => {
    const real = await hashPassword('correct horse battery staple');

    const t0 = process.hrtime.bigint();
    await verifyPassword('guess', real);
    const realNs = Number(process.hrtime.bigint() - t0);

    const t1 = process.hrtime.bigint();
    await verifyPassword('guess', DUMMY_PASSWORD_HASH);
    const dummyNs = Number(process.hrtime.bigint() - t1);

    // Loose bound on purpose — this asserts "the same order of magnitude", i.e.
    // that a derivation happened at all, not a wall-clock guarantee that would
    // flake on a loaded CI box.
    expect(dummyNs).toBeGreaterThan(realNs / 10);
  });
});

describe('encrypt / decrypt', () => {
  it('round-trips a secret', () => {
    const key = 'a'.repeat(32);
    const ciphertext = encrypt('ghp_realtoken', key);
    expect(decrypt(ciphertext, key)).toBe('ghp_realtoken');
    expect(ciphertext).not.toContain('ghp_realtoken');
  });

  it('rejects a ciphertext decrypted with the wrong key (GCM tag)', () => {
    const ciphertext = encrypt('ghp_realtoken', 'a'.repeat(32));
    expect(() => decrypt(ciphertext, 'b'.repeat(32))).toThrow();
  });
});
