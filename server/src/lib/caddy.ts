import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import ejs from 'ejs';
import { templatePath } from './asset-paths.js';

// Checked at call time (not cached at module load) so tests can stub
// process.platform per-case regardless of the host OS actually running them.
function isMac(): boolean {
  return process.platform === 'darwin';
}

export const CADDY_ADMIN_URL = 'http://localhost:2019';

/**
 * Where Caddy's admin API lives. Must match CADDY_ADMIN_SOCKET in
 * pipeline/caddy-config.ts, which is what actually configures Caddy.
 */
const ADMIN_SOCKET = process.env.FD_CADDY_ADMIN_SOCKET || '/run/caddy/admin.sock';

/**
 * Read from Caddy's admin API, over the unix socket when it exists and the TCP
 * port otherwise.
 *
 * Hand-rolled on node:http rather than `fetch` because fetch cannot speak to a
 * unix socket at all — there is no `socketPath` in the WHATWG API, and reaching
 * for undici's dispatcher to get one would be a heavier dependency than this.
 *
 * Same dual-transport reasoning as applyCaddyConfig: a fleet migrates one host at
 * a time, so both endpoints must work until every host has re-applied its config.
 */
function adminGet(path: string, timeoutMs = 5_000): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const useSocket = existsSync(ADMIN_SOCKET);
    /**
     * No Origin header, deliberately.
     *
     * Caddy's admin API rejects a MISMATCHED origin but allows a request that
     * carries none — such a request cannot have come from a browser, so there is
     * nothing to protect against. The old code hardcoded
     * `Origin: http://localhost:2019`, which matched the TCP listener; over the
     * socket Caddy expects something else entirely and answers
     * `403 client is not allowed to access from origin`. Verified on the live
     * host: with that header 403, without it 200.
     */
    const req = httpRequest(
      useSocket
        ? { socketPath: ADMIN_SOCKET, path, method: 'GET' }
        : { host: 'localhost', port: 2019, path, method: 'GET' },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Caddy admin API timed out')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * The routes Caddy is ACTUALLY serving, as opposed to what the DB intends.
 *
 * The server key is `main`. It read `srv0` for a long time — a leftover from the
 * v1 Caddyfile layout — so every request 404'd, the caller saw an empty route
 * list, and a domain that was live and serving still displayed its TLS status as
 * "pending" forever. Nothing failed loudly; the panel just quietly always
 * reported the same wrong answer.
 */
export async function fetchLiveRoutes(): Promise<CaddyRoute[]> {
  const { status, body } = await adminGet('/config/apps/http/servers/main/routes');
  if (status !== 200) return [];
  const parsed: unknown = JSON.parse(body);
  return Array.isArray(parsed) ? (parsed as CaddyRoute[]) : [];
}

export interface CaddyRoute {
  '@id': string;
  match: Array<{ host: string[] }>;
  handle: Array<Record<string, unknown>>;
  terminal: boolean;
}

export interface ReloadResult {
  success: boolean;
  error?: string;
}

function stub(operation: string): void {
  console.warn(`[caddy] STUB: ${operation} (macOS dev mode)`);
}

export async function generateRouteConfig(
  domain: string,
  port: number,
  isStatic: boolean,
  runtimeDir?: string,
  outputDir?: string,
): Promise<CaddyRoute> {
  const handlers: Array<Record<string, unknown>> = [
    { handler: 'encode', encodings: { gzip: {}, zstd: {} } },
  ];

  if (isStatic) {
    if (!runtimeDir) {
      throw new Error('runtimeDir is required for static projects');
    }
    const resolvedOutput = outputDir ?? 'dist';
    handlers.push({
      handler: 'file_server',
      root: `${runtimeDir}/${resolvedOutput}`,
    });
  } else {
    handlers.push({
      handler: 'reverse_proxy',
      upstreams: [{ dial: `127.0.0.1:${port}` }],
    });
  }

  return {
    '@id': `route-${domain}`,
    match: [{ host: [domain] }],
    handle: handlers,
    terminal: true,
  };
}

export async function validateConfig(): Promise<boolean> {
  if (isMac()) {
    stub('validateConfig');
    return true;
  }

  try {
    // Via adminGet, not fetch: the admin API is a unix socket now.
    const { status } = await adminGet('/config/');
    return status === 200;
  } catch {
    return false;
  }
}

/**
 * DEAD v1 code — do not call.
 *
 * `caddy reload --config /etc/caddy/Caddyfile` targets a file that does not exist
 * in the V2 model: Caddy runs with `--resume` and its config arrives over the
 * admin API. Calling this would fail, and on a host that happens to have a stale
 * Caddyfile it would replace the panel's live config with it. The same footgun
 * was removed from the systemd unit's ExecReload. Kept only because it still has
 * tests; applyCaddyConfig in pipeline/caddy-config.ts is the real path.
 */
export async function reloadCaddy(): Promise<ReloadResult> {
  if (isMac()) {
    stub('reloadCaddy');
    return { success: true };
  }

  try {
    execFileSync('caddy', ['reload', '--config', '/etc/caddy/Caddyfile']);
    return { success: true };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, error: message };
  }
}

export async function getCaddyStatus(): Promise<string> {
  if (isMac()) {
    stub('getCaddyStatus');
    return 'inactive';
  }

  try {
    const output = execFileSync('systemctl', ['is-active', 'caddy'], {
      encoding: 'utf-8',
    });
    return output.trim();
  } catch (err: unknown) {
    if (
      err &&
      typeof err === 'object' &&
      'stdout' in err &&
      typeof (err as { stdout: unknown }).stdout === 'string'
    ) {
      return (err as { stdout: string }).stdout.trim() || 'unknown';
    }
    return 'unknown';
  }
}

export async function generateBaseCaddyfile(
  platformDomain: string,
  serverPort: number,
  adminDomain?: string,
): Promise<string> {
  const template = readFileSync(templatePath('caddyfile.ejs'), 'utf-8');
  return ejs.render(template, { platformDomain, serverPort, adminDomain: adminDomain || '' });
}

export function writeCaddyfile(content: string): void {
  if (isMac()) {
    stub('writeCaddyfile');
    return;
  }
  writeFileSync('/etc/caddy/Caddyfile', content, 'utf-8');
}
