import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../..');

describe('panel proxy authentication installation contract', () => {
  it.each(['scripts/dist/install.sh', 'scripts/prepare-host.sh'])(
    '%s provisions a persistent secret without rotating an existing one',
    (relative) => {
      const source = readFileSync(resolve(ROOT, relative), 'utf8');
      expect(source).toContain('PANEL_PROXY_SECRET');
      expect(source).toContain('openssl rand -hex 32');
      expect(source).toMatch(/grep[^\n]+PANEL_PROXY_SECRET|PANEL_PROXY_SECRET:-/);
    },
  );

  it('refreshes Caddy before opening the panel listener', () => {
    const source = readFileSync(resolve(ROOT, 'server/src/index.ts'), 'utf8');
    const refresh = source.indexOf('void refreshLocalProxyAuthentication().finally');
    const listen = source.indexOf('serve({ fetch: app.fetch, port, hostname })', refresh);
    expect(refresh).toBeGreaterThan(-1);
    expect(listen).toBeGreaterThan(refresh);
  });
});
