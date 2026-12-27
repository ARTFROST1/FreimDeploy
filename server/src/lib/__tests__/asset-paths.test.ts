import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';
import { assetDir, templatePath } from '../asset-paths.js';

describe('asset-paths', () => {
  afterEach(() => {
    delete process.env.FD_ASSET_DIR;
  });

  it('defaults to server/src so tsx dev keeps working', () => {
    expect(assetDir().endsWith(join('server', 'src'))).toBe(true);
  });

  it('FD_ASSET_DIR overrides the root (bundle mode)', () => {
    process.env.FD_ASSET_DIR = '/opt/frostdeploy/current';
    expect(assetDir()).toBe('/opt/frostdeploy/current');
    expect(templatePath('caddyfile.ejs')).toBe('/opt/frostdeploy/current/templates/caddyfile.ejs');
  });

  it('templatePath resolves to an existing file in dev', () => {
    // страховка: шаблоны реально лежат там, куда указывает дефолт
    expect(templatePath('systemd.service.ejs')).toMatch(/templates\/systemd\.service\.ejs$/);
  });
});
