import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  generateRouteConfig,
  validateConfig,
  reloadCaddy,
  getCaddyStatus,
  generateBaseCaddyfile,
} from '../caddy';

// The "macOS stub" describe blocks below exercise dev-mode branches that key
// off process.platform === 'darwin'. Pin the platform for their duration so
// the assertions hold on any CI runner (Linux included), not just a
// developer's Mac — otherwise these functions take their real, non-stubbed
// path (hitting a real caddy binary / admin API / the internet) on Linux.
const REAL_PLATFORM = process.platform;
function stubPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}
function restorePlatform(): void {
  Object.defineProperty(process, 'platform', { value: REAL_PLATFORM, configurable: true });
}

describe('generateRouteConfig', () => {
  it('generates reverse_proxy config for SSR project', async () => {
    const route = await generateRouteConfig('example.com', 4321, false);
    expect(route['@id']).toBe('route-example.com');
    expect(route.match[0]!.host).toEqual(['example.com']);
    expect(route.handle).toHaveLength(2);
    expect(route.handle[0]).toEqual({ handler: 'encode', encodings: { gzip: {}, zstd: {} } });
    expect(route.handle[1]).toMatchObject({
      handler: 'reverse_proxy',
      upstreams: [{ dial: '127.0.0.1:4321' }],
    });
    expect(route.terminal).toBe(true);
  });

  it('generates file_server config for static project', async () => {
    const route = await generateRouteConfig('static.com', 0, true, '/var/www/blog', 'dist');
    expect(route.handle[1]).toMatchObject({ handler: 'file_server', root: '/var/www/blog/dist' });
  });

  it('defaults outputDir to dist for static project', async () => {
    const route = await generateRouteConfig('static.com', 0, true, '/var/www/blog');
    expect(route.handle[1]).toMatchObject({ handler: 'file_server', root: '/var/www/blog/dist' });
  });

  it('throws when runtimeDir missing for static project', async () => {
    await expect(generateRouteConfig('static.com', 0, true)).rejects.toThrow(
      'runtimeDir is required',
    );
  });

  it('includes encode gzip/zstd in all configs', async () => {
    const route = await generateRouteConfig('test.com', 3000, false);
    const encoder = route.handle[0];
    expect(encoder).toEqual({ handler: 'encode', encodings: { gzip: {}, zstd: {} } });
  });
});

describe('validateConfig (macOS stub)', () => {
  beforeEach(() => stubPlatform('darwin'));
  afterEach(restorePlatform);

  it('returns true on macOS', async () => {
    const result = await validateConfig();
    expect(result).toBe(true);
  });
});

describe('reloadCaddy (macOS stub)', () => {
  beforeEach(() => stubPlatform('darwin'));
  afterEach(restorePlatform);

  it('returns { success: true } on macOS', async () => {
    const result = await reloadCaddy();
    expect(result).toEqual({ success: true });
  });
});

describe('getCaddyStatus (macOS stub)', () => {
  beforeEach(() => stubPlatform('darwin'));
  afterEach(restorePlatform);

  it('returns inactive on macOS', async () => {
    const result = await getCaddyStatus();
    expect(result).toBe('inactive');
  });
});

describe('generateBaseCaddyfile', () => {
  it('renders Caddyfile with platform domain and port', async () => {
    const result = await generateBaseCaddyfile('deploy.example.com', 9000);
    expect(result).toContain('deploy.example.com');
    expect(result).toContain('127.0.0.1:9000');
    expect(result).toContain('admin localhost:2019');
    expect(result).toContain('encode gzip zstd');
  });
});
