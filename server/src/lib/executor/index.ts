import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Server } from '@fd/shared';
import type { Executor } from './types';
import { LocalExecutor } from './local';
import { SshExecutor, type SshTarget } from './ssh';
import { guardExecutor } from './guard';

export type { Executor, ExecOpts, ExecResult } from './types';
export { LocalExecutor } from './local';
export { SshExecutor, type SshTarget, rsyncPush } from './ssh';
export { guardExecutor, GuardedExecutor, GuestGuardError } from './guard';
export { shellQuote } from './spawn';

const RUNTIME_DIR = join(homedir(), '.frostdeploy');
const KEYS_DIR = join(RUNTIME_DIR, 'keys');
const MUX_DIR = join(RUNTIME_DIR, 'mux');
const KNOWN_HOSTS_DIR = join(RUNTIME_DIR, 'known-hosts');

const localExecutor = new LocalExecutor();

/** Resolves the decrypted private key for a server (implemented by ssh-key-service) */
export type PrivateKeyResolver = (sshKeyId: string) => Promise<string>;

export function knownHostsHostToken(host: string, port: number): string {
  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return port === 22 ? bareHost : `[${bareHost}]:${port}`;
}

type SshServer = Pick<
  Server,
  | 'id'
  | 'host'
  | 'sshPort'
  | 'sshUser'
  | 'sshKeyId'
  | 'sshHostPublicKey'
  | 'sshHostFingerprint'
  | 'isLocal'
  | 'profile'
>;

/**
 * Materialize a server's decrypted private key to a 0600 file and return the
 * SSH connection target. Shared by getExecutor and the guest rsync path.
 */
export async function getSshTarget(
  server: Pick<
    Server,
    'id' | 'host' | 'sshPort' | 'sshUser' | 'sshKeyId' | 'sshHostPublicKey' | 'sshHostFingerprint'
  >,
  resolvePrivateKey: PrivateKeyResolver,
): Promise<SshTarget> {
  if (!server.sshHostPublicKey || !server.sshHostFingerprint) {
    throw new Error(
      `SSH host key for server ${server.host} is not verified. ` +
        'Scan it and confirm the fingerprint through an independent channel before connecting.',
    );
  }
  if (!server.sshKeyId) {
    throw new Error(`Server ${server.host} has no SSH key configured`);
  }
  await fs.mkdir(KEYS_DIR, { recursive: true, mode: 0o700 });
  await fs.mkdir(MUX_DIR, { recursive: true, mode: 0o700 });

  const keyPath = join(KEYS_DIR, `${server.id}.key`);
  const privateKey = await resolvePrivateKey(server.sshKeyId);
  // Rewrite each time — cheap, and stays correct after key rotation
  await fs.writeFile(keyPath, privateKey, { mode: 0o600 });
  await fs.chmod(keyPath, 0o600);

  // Opportunistically drop keys nothing is using. See sweepStaleKeys.
  void sweepStaleKeys();

  await fs.mkdir(KNOWN_HOSTS_DIR, { recursive: true, mode: 0o700 });
  const knownHostsPath = join(KNOWN_HOSTS_DIR, `${server.id}.known_hosts`);
  const hostToken = knownHostsHostToken(server.host, server.sshPort);
  const content = `${hostToken} ${server.sshHostPublicKey}\n`;
  const temp = `${knownHostsPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, content, { mode: 0o600, flag: 'wx' });
    await fs.rename(temp, knownHostsPath);
  } finally {
    await fs.rm(temp, { force: true });
  }
  await fs.chmod(knownHostsPath, 0o600);
  const controlId = `${server.id}-${server.sshHostFingerprint.slice(-12).replace(/[^A-Za-z0-9]/g, '')}`;

  return {
    host: server.host,
    port: server.sshPort,
    user: server.sshUser,
    privateKeyPath: keyPath,
    knownHostsPath,
    controlId,
  };
}

/**
 * How long a materialized key may sit unused before it is deleted.
 *
 * Must comfortably exceed SSH's ControlPersist (300s) — while a multiplexed
 * master connection is alive a later command may still need to re-read the key,
 * and deleting it early would break deploys with a confusing auth failure.
 */
const KEY_MAX_AGE_MS = 15 * 60 * 1000;

/**
 * Delete decrypted private keys that have not been touched recently.
 *
 * The whole encryption-at-rest story is "a stolen DB is useless without
 * ENCRYPTION_KEY" — but this directory held PLAINTEXT root SSH keys for every
 * managed server, written once and never removed (AUDIT H-2). A file-read
 * primitive as the service user, a mis-scoped backup, or a host snapshot handed
 * over root on the whole fleet without needing the key at all.
 *
 * A time-based sweep rather than a delete-after-use `finally`: the SSH transport
 * keeps a multiplexed master alive between commands, so eager deletion races the
 * connection it belongs to. This bounds exposure to minutes instead of forever
 * while staying safe for concurrent deploys.
 *
 * Best-effort by design — never let cleanup break a deploy.
 */
export async function sweepStaleKeys(now: number = Date.now()): Promise<number> {
  let removed = 0;
  try {
    const entries = await fs.readdir(KEYS_DIR);
    for (const name of entries) {
      if (!name.endsWith('.key')) continue;
      const full = join(KEYS_DIR, name);
      try {
        const st = await fs.stat(full);
        // mtime, not atime: relatime makes atime unreliable, and every use
        // rewrites the file anyway (see getSshTarget above).
        if (now - st.mtimeMs > KEY_MAX_AGE_MS) {
          await fs.rm(full, { force: true });
          removed++;
        }
      } catch {
        /* raced with another sweep or a concurrent write — ignore */
      }
    }
  } catch {
    /* directory absent (no remote server ever configured) — nothing to do */
  }
  return removed;
}

/**
 * Returns the executor for a server. Local servers bypass SSH entirely;
 * remote servers get a multiplexed SSH transport. GUEST servers are wrapped in
 * a GuardedExecutor so no owner operation (systemctl/ufw/caddy/write to /etc)
 * can ever reach a foreign production box (doc/V2-PLAN.md §13.2, layer 3).
 */
export async function getExecutor(
  server: SshServer,
  resolvePrivateKey: PrivateKeyResolver,
): Promise<Executor> {
  if (server.isLocal) {
    return localExecutor;
  }
  const ssh = new SshExecutor(await getSshTarget(server, resolvePrivateKey));
  // Guest mode retired 2026-08-13 — branch kept for existing rows; do not extend.
  return server.profile === 'guest' ? guardExecutor(ssh) : ssh;
}

/** Direct access to the local executor (control-plane-side operations) */
export function getLocalExecutor(): Executor {
  return localExecutor;
}
