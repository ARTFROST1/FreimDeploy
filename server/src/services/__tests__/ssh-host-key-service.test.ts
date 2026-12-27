import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseSshKeyscan, sshHostKeyFingerprint } from '../ssh-host-key-service.js';

function key(algorithm: string, payload = Buffer.alloc(32, 7)): string {
  const name = Buffer.from(algorithm);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(name.length);
  return `${algorithm} ${Buffer.concat([length, name, payload]).toString('base64')}`;
}

describe('SSH host key discovery', () => {
  it('computes the OpenSSH SHA256 fingerprint from the wire blob', () => {
    const publicKey = key('ssh-ed25519');
    const blob = Buffer.from(publicKey.split(' ')[1]!, 'base64');
    const expected = createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
    expect(sshHostKeyFingerprint(publicKey)).toBe(`SHA256:${expected}`);
  });

  it('parses candidates, deduplicates them and prefers ed25519', () => {
    const rsa = key('ssh-rsa');
    const ed = key('ssh-ed25519');
    const result = parseSshKeyscan(
      `# banner\nexample.test ${rsa}\nexample.test ${ed}\nexample.test ${ed}\n`,
    );
    expect(result.map((item) => item.algorithm)).toEqual(['ssh-ed25519', 'ssh-rsa']);
  });

  it('rejects a label that does not match the signed wire blob', () => {
    const mislabeled = `ssh-rsa ${key('ssh-ed25519').split(' ')[1]}`;
    expect(() => sshHostKeyFingerprint(mislabeled)).toThrow(/algorithm label/);
  });

  it('ignores malformed and unsupported scanner output', () => {
    expect(parseSshKeyscan('host ssh-dss AAAA\nhost ssh-ed25519 garbage')).toEqual([]);
  });
});
