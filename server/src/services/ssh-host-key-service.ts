import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ALGORITHMS = new Set([
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'rsa-sha2-256',
  'rsa-sha2-512',
  'ssh-rsa',
]);
const ALGORITHM_PRIORITY = [
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'rsa-sha2-512',
  'rsa-sha2-256',
  'ssh-rsa',
];

export interface ScannedSshHostKey {
  publicKey: string;
  fingerprint: string;
  algorithm: string;
}

export function sshHostKeyFingerprint(publicKey: string): string {
  const fields = publicKey.trim().split(/\s+/);
  if (fields.length !== 2 || !ALGORITHMS.has(fields[0]!))
    throw new Error('Unsupported SSH host key');
  const decoded = Buffer.from(fields[1]!, 'base64');
  if (
    decoded.length < 32 ||
    decoded.toString('base64').replace(/=+$/, '') !== fields[1]!.replace(/=+$/, '')
  ) {
    throw new Error('Malformed SSH host key');
  }
  if (decoded.length < 4) throw new Error('Malformed SSH host key');
  const nameLength = decoded.readUInt32BE(0);
  if (nameLength < 1 || nameLength > decoded.length - 4) throw new Error('Malformed SSH host key');
  if (decoded.subarray(4, 4 + nameLength).toString('ascii') !== fields[0]) {
    throw new Error('SSH host key algorithm label does not match its wire blob');
  }
  return `SHA256:${createHash('sha256').update(decoded).digest('base64').replace(/=+$/, '')}`;
}

export function parseSshKeyscan(output: string): ScannedSshHostKey[] {
  const seen = new Set<string>();
  const keys: ScannedSshHostKey[] = [];
  for (const raw of output.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const fields = line.split(/\s+/);
    if (fields.length < 3 || !ALGORITHMS.has(fields[1]!)) continue;
    const publicKey = `${fields[1]} ${fields[2]}`;
    if (seen.has(publicKey)) continue;
    try {
      keys.push({
        publicKey,
        fingerprint: sshHostKeyFingerprint(publicKey),
        algorithm: fields[1]!,
      });
      seen.add(publicKey);
    } catch {
      // Ignore malformed scanner output; never offer it for owner confirmation.
    }
  }
  return keys.sort(
    (a, b) => ALGORITHM_PRIORITY.indexOf(a.algorithm) - ALGORITHM_PRIORITY.indexOf(b.algorithm),
  );
}

/** Network observation only. The owner must compare the fingerprint out of band. */
export async function scanSshHostKeys(host: string, port: number): Promise<ScannedSshHostKey[]> {
  const { stdout } = await execFileAsync(
    'ssh-keyscan',
    ['-T', '10', '-p', String(port), '-t', 'ed25519,ecdsa,rsa', '--', host],
    { timeout: 15_000, maxBuffer: 256 * 1024 },
  );
  const keys = parseSshKeyscan(stdout);
  if (keys.length === 0) throw new Error('SSH server returned no supported host keys');
  return keys;
}
