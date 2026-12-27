import { describe, it, expect } from 'vitest';
import { encryptBackup, decryptBackup } from '../backup-crypto.js';

describe('backup-crypto', () => {
  const data = Buffer.from('SQLite format 3\0'.repeat(1000)); // compressible

  it('round-trips', async () => {
    const blob = await encryptBackup(data, 'correct horse battery staple');
    expect(await decryptBackup(blob, 'correct horse battery staple')).toEqual(data);
  });

  it('compresses (blob smaller than repetitive input)', async () => {
    const blob = await encryptBackup(data, 'pw');
    expect(blob.length).toBeLessThan(data.length);
  });

  it('rejects the wrong passphrase', async () => {
    const blob = await encryptBackup(data, 'right');
    await expect(decryptBackup(blob, 'wrong')).rejects.toThrow(/wrong passphrase/i);
  });

  it('rejects a tampered blob', async () => {
    const blob = await encryptBackup(data, 'pw');
    blob[blob.length - 1]! ^= 0xff;
    await expect(decryptBackup(blob, 'pw')).rejects.toThrow();
  });

  it('rejects a non-backup blob', async () => {
    await expect(decryptBackup(Buffer.from('random junk data here'), 'pw')).rejects.toThrow(
      /bad magic/i,
    );
  });

  it('uses a fresh salt+iv each time (different ciphertext)', async () => {
    const a = await encryptBackup(data, 'pw');
    const b = await encryptBackup(data, 'pw');
    expect(a.equals(b)).toBe(false);
  });

  describe('reads a blob from the pre-async (gzipSync/gunzipSync) implementation', () => {
    // GOLDEN FIXTURE — do not regenerate this with the current implementation.
    //
    // This blob was NOT produced by encryptBackup() above. It was produced by
    // the synchronous predecessor at commit 72dd3b7 (server/src/services/
    // backup-crypto.ts before Task 8's gzipSync/gunzipSync -> promisify(gzip)/
    // promisify(gunzip) rewrite), via `git show 72dd3b7:server/src/services/
    // backup-crypto.ts`, copied into a throwaway script outside the repo, and
    // run once with node to get a real blob for a known plaintext + passphrase.
    // The script is not part of this repo.
    //
    // The point of the test is that a blob produced by OLD code opens with the
    // NEW async decryptBackup(). Re-encrypting the plaintext below with the
    // current encryptBackup() and asserting a round-trip (as an earlier version
    // of this test did) only proves the new code agrees with itself — it says
    // nothing about the old code. If this fixture is ever "refreshed" by
    // re-running the current encryptBackup(), the test stops proving anything.
    const PLAINTEXT =
      'golden fixture: FrostDeploy backup blob from the pre-async sync implementation';
    const PASSPHRASE = 'golden-fixture-passphrase-72dd3b7';
    const OLD_BLOB_BASE64 =
      'RkRCSzEUHMXpbZBEaJ3Os4cgvTEKo56wioQz3cGHTe6Ui6aqtbGUaFAnVCzZVbrpxn3v3n1EIi8dUfuoGoU+ePcKVnGocTiFrXDxrohIJq4syJLSs2NDt1X5L4mUavIw5FP43wB0Bin0mwE2DGkg+OffDsFX4IgVZjCwiRosWFccDcNw2pD/Sh1K+w==';

    it('has the FDBK1 magic header, matching the documented format', () => {
      const blob = Buffer.from(OLD_BLOB_BASE64, 'base64');
      expect(blob.subarray(0, 5).toString()).toBe('FDBK1');
    });

    it('decrypts to the exact original plaintext under the new async decryptBackup', async () => {
      const blob = Buffer.from(OLD_BLOB_BASE64, 'base64');
      const plaintext = await decryptBackup(blob, PASSPHRASE);
      expect(plaintext.toString('utf8')).toBe(PLAINTEXT);
    });
  });
});
