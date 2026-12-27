import { describe, it, expect } from 'vitest';
import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import {
  packCoreContainer,
  unpackCoreContainer,
  encryptBackup,
  encryptCoreBackup,
  decryptAnyBackup,
} from '../backup-crypto.js';

/**
 * Stage 8, task 2 (docs/superpowers/plans/2026-08-16-backups-stage8-second-arm.md;
 * spec §11): FDBK2 — the platform core as ONE self-contained blob. Same
 * scrypt+GCM envelope as FDBK1, different magic, container payload.
 */

describe('packCoreContainer / unpackCoreContainer', () => {
  it('round-trips multiple files byte-exactly', () => {
    const files = [
      { name: 'data.db', data: Buffer.from('sqlite-bytes-1') },
      { name: 'portal.db', data: Buffer.from('sqlite-bytes-2') },
      { name: 'portal.env', data: Buffer.from('PORTAL_ENCRYPTION_KEY=abc\n') },
      { name: 'panel.env', data: Buffer.alloc(0) }, // empty file survives too
    ];
    const unpacked = unpackCoreContainer(packCoreContainer(files));
    expect(unpacked.map((f) => f.name)).toEqual(files.map((f) => f.name));
    for (let i = 0; i < files.length; i++) {
      expect(unpacked[i]!.data.equals(files[i]!.data)).toBe(true);
    }
  });

  it('rejects path-traversal and absolute names on unpack (offline tool writes by name)', () => {
    for (const name of ['../evil', '/etc/passwd', 'a/b', 'a\\b', '']) {
      const forged = packCoreContainer([{ name: 'ok', data: Buffer.from('x') }]);
      // Forge the index by re-packing with a hostile name bypassing pack's own
      // validation: patch the JSON directly.
      const headerLen = forged.readUInt32BE(0);
      const header = JSON.parse(forged.subarray(4, 4 + headerLen).toString()) as Array<{
        name: string;
        bytes: number;
      }>;
      header[0]!.name = name;
      const patched = Buffer.from(JSON.stringify(header));
      const rebuilt = Buffer.concat([
        (() => {
          const b = Buffer.alloc(4);
          b.writeUInt32BE(patched.length);
          return b;
        })(),
        patched,
        forged.subarray(4 + headerLen),
      ]);
      expect(() => unpackCoreContainer(rebuilt)).toThrow();
    }
  });

  it('rejects a truncated container', () => {
    const packed = packCoreContainer([{ name: 'data.db', data: Buffer.from('0123456789') }]);
    expect(() => unpackCoreContainer(packed.subarray(0, packed.length - 3))).toThrow();
  });
});

describe('encryptCoreBackup / decryptAnyBackup', () => {
  it('FDBK2 round-trips through the envelope', async () => {
    const files = [
      { name: 'data.db', data: Buffer.from('DATA') },
      { name: 'portal.db', data: Buffer.from('PORTAL') },
    ];
    const blob = await encryptCoreBackup(files, 'passphrase-1');
    expect(blob.subarray(0, 5).toString()).toBe('FDBK2');

    const out = await decryptAnyBackup(blob, 'passphrase-1');
    expect(out.format).toBe('FDBK2');
    expect(out.files.map((f) => f.name)).toEqual(['data.db', 'portal.db']);
    expect(out.files[0]!.data.toString()).toBe('DATA');
  });

  it('still opens a legacy FDBK1 blob as a single data.db', async () => {
    const blob = await encryptBackup(Buffer.from('LEGACY-DB'), 'passphrase-1');
    const out = await decryptAnyBackup(blob, 'passphrase-1');
    expect(out.format).toBe('FDBK1');
    expect(out.files).toHaveLength(1);
    expect(out.files[0]!.name).toBe('data.db');
    expect(out.files[0]!.data.toString()).toBe('LEGACY-DB');
  });

  it('still opens a blob encrypted with the historical N=16384 KDF', async () => {
    const passphrase = 'legacy-passphrase';
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = scryptSync(passphrase, salt, 32, {
      N: 16_384,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    });
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(gzipSync(Buffer.from('LEGACY-KDF'))),
      cipher.final(),
    ]);
    const blob = Buffer.concat([Buffer.from('FDBK1'), salt, iv, cipher.getAuthTag(), ciphertext]);

    const out = await decryptAnyBackup(blob, passphrase);
    expect(out.files[0]!.data.toString()).toBe('LEGACY-KDF');
  });

  it('wrong passphrase fails for both formats', async () => {
    const v1 = await encryptBackup(Buffer.from('x'), 'right');
    const v2 = await encryptCoreBackup([{ name: 'data.db', data: Buffer.from('x') }], 'right');
    await expect(decryptAnyBackup(v1, 'wrong')).rejects.toThrow();
    await expect(decryptAnyBackup(v2, 'wrong')).rejects.toThrow();
  });

  it('rejects an unknown magic', async () => {
    await expect(decryptAnyBackup(Buffer.from('GARBAGE-BLOB'), 'p')).rejects.toThrow(/backup/i);
  });
});
