import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import { dirname } from 'node:path';

export const PROXY_AUTH_HEADER = 'x-freim-proxy-auth';
const DEFAULT_READY_FILE = '/var/lib/frostdeploy/proxy-auth-ready';

let readyInProcess = false;

function secret(): string | null {
  const value = process.env.PANEL_PROXY_SECRET?.trim() ?? '';
  return /^[a-f0-9]{64}$/i.test(value) ? value : null;
}

function readyFile(): string {
  return process.env.FD_PROXY_AUTH_READY_FILE || DEFAULT_READY_FILE;
}

/** Once ready has been persisted, restarts remain fail-closed if Caddy is down. */
export function proxyAuthEnforced(): boolean {
  // The marker is irreversible automatically. If the environment is later
  // damaged or the secret removed, accepting unauthenticated forwarded
  // headers would silently turn an operational mistake into a bypass.
  return readyInProcess || existsSync(readyFile());
}

/** Fixed-length digest comparison avoids both timing and length side channels. */
export function validProxyAuthHeader(value: string | null | undefined): boolean {
  const expected = secret();
  if (!expected || !value) return false;
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(value).digest();
  return timingSafeEqual(a, b);
}

/** Called only after Caddy accepted a config which injects the secret header. */
export async function markProxyAuthReady(): Promise<void> {
  if (!secret()) return;
  readyInProcess = true;
  const path = readyFile();
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o750 });
  await fs.writeFile(path, 'ready\n', { mode: 0o600 });
  await fs.chmod(path, 0o600);
}

export function panelProxySecret(): string | null {
  return secret();
}

/** Test-only reset for the module-local successful-rollout latch. */
export function _resetProxyAuthReady(): void {
  readyInProcess = false;
}
