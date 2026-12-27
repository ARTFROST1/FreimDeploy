import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  _resetProxyAuthReady,
  markProxyAuthReady,
  panelProxySecret,
  proxyAuthEnforced,
  validProxyAuthHeader,
} from '../proxy-auth.js';

describe('panel proxy authentication rollout', () => {
  let dir: string;
  const originalSecret = process.env.PANEL_PROXY_SECRET;
  const originalReadyFile = process.env.FD_PROXY_AUTH_READY_FILE;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fd-proxy-auth-'));
    process.env.FD_PROXY_AUTH_READY_FILE = join(dir, 'ready');
    process.env.PANEL_PROXY_SECRET = 'a'.repeat(64);
    _resetProxyAuthReady();
  });

  afterEach(async () => {
    if (originalSecret === undefined) delete process.env.PANEL_PROXY_SECRET;
    else process.env.PANEL_PROXY_SECRET = originalSecret;
    if (originalReadyFile === undefined) delete process.env.FD_PROXY_AUTH_READY_FILE;
    else process.env.FD_PROXY_AUTH_READY_FILE = originalReadyFile;
    _resetProxyAuthReady();
    await rm(dir, { recursive: true, force: true });
  });

  it('compares the proxy credential and rejects missing or incorrect values', () => {
    expect(panelProxySecret()).toBe('a'.repeat(64));
    expect(validProxyAuthHeader('a'.repeat(64))).toBe(true);
    expect(validProxyAuthHeader('b'.repeat(64))).toBe(false);
    expect(validProxyAuthHeader(undefined)).toBe(false);
  });

  it('does not enforce until Caddy has accepted the authenticated route', async () => {
    expect(proxyAuthEnforced()).toBe(false);
    await markProxyAuthReady();
    expect(proxyAuthEnforced()).toBe(true);
    expect(await readFile(process.env.FD_PROXY_AUTH_READY_FILE!, 'utf8')).toBe('ready\n');
    expect((await stat(process.env.FD_PROXY_AUTH_READY_FILE!)).mode & 0o777).toBe(0o600);
  });

  it('persists strict mode across process restarts', async () => {
    await markProxyAuthReady();
    _resetProxyAuthReady();
    expect(proxyAuthEnforced()).toBe(true);
  });

  it('never enables enforcement with a malformed secret', async () => {
    process.env.PANEL_PROXY_SECRET = 'too-short';
    await markProxyAuthReady();
    expect(panelProxySecret()).toBeNull();
    expect(proxyAuthEnforced()).toBe(false);
  });

  it('fails closed if the persisted installation loses its secret', async () => {
    await writeFile(process.env.FD_PROXY_AUTH_READY_FILE!, 'ready\n');
    delete process.env.PANEL_PROXY_SECRET;
    expect(proxyAuthEnforced()).toBe(true);
    expect(validProxyAuthHeader('a'.repeat(64))).toBe(false);
  });
});
