import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAstro, stripJsComments, fsRepoReader } from '../detector-service.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fd-astro-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (content: string) => writeFileSync(join(dir, 'astro.config.mjs'), content);

describe('stripJsComments', () => {
  it('removes line and block comments', () => {
    expect(stripJsComments('a // gone\nb')).toContain('a ');
    expect(stripJsComments('a // gone\nb')).not.toContain('gone');
    expect(stripJsComments('x /* gone */ y')).not.toContain('gone');
  });

  it('leaves a URL inside a string intact', () => {
    expect(stripJsComments("const s = 'https://example.com';")).toContain('https://example.com');
  });
});

// The starter template ships a commented-out "uncomment the node adapter" hint.
// Substring-matching the raw file for "adapter" classified that plainly static
// site as SSR, so it was given a port and failed installing a systemd unit for
// a process that does not exist.
describe('resolveAstro', () => {
  it('reads a static site with commented-out adapter hints as static', async () => {
    write(`export default defineConfig({
  // HYBRID: keep output:'static' and just uncomment the node adapter
  output: 'static',
  // adapter: node({ mode: 'standalone' }),
  // output: 'server',
});`);
    expect(await resolveAstro(fsRepoReader(dir))).toBe('astro-static');
  });

  it('reads an explicit server output as SSR', async () => {
    write(`export default defineConfig({ output: 'server' });`);
    expect(await resolveAstro(fsRepoReader(dir))).toBe('astro-ssr');
  });

  it('reads an active adapter as SSR even with static output (hybrid)', async () => {
    write(`export default defineConfig({
  output: 'static',
  adapter: node({ mode: 'standalone' }),
});`);
    expect(await resolveAstro(fsRepoReader(dir))).toBe('astro-ssr');
  });

  it('ignores an adapter mentioned only in a block comment', async () => {
    write(`/* adapter: node() would make this SSR */
export default defineConfig({ output: 'static' });`);
    expect(await resolveAstro(fsRepoReader(dir))).toBe('astro-static');
  });

  it('defaults to static when the config says nothing', async () => {
    write(`export default defineConfig({ site: 'https://example.com' });`);
    expect(await resolveAstro(fsRepoReader(dir))).toBe('astro-static');
  });

  it('defaults to static when there is no config at all', async () => {
    expect(await resolveAstro(fsRepoReader(dir))).toBe('astro-static');
  });
});
