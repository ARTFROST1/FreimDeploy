// build/bundle.mjs — bundles the panel, the portal backend and the
// reset-password tool into dist/bundle/. better-sqlite3 stays external
// (native .node binary, shipped as node_modules/ in the tarball).
import { build } from 'esbuild';
import { rmSync } from 'node:fs';

rmSync('dist/bundle', { recursive: true, force: true });

/** CJS deps inside an ESM bundle need a require() shim. */
const banner = {
  js: "import { createRequire as __fdCreateRequire } from 'node:module'; const require = __fdCreateRequire(import.meta.url);",
};

const common = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  minify: true,
  sourcemap: false,
  external: ['better-sqlite3'],
  banner,
  logLevel: 'info',
};

await build({ ...common, entryPoints: ['server/src/index.ts'], outfile: 'dist/bundle/server.js' });
await build({
  ...common,
  entryPoints: ['server/scripts/reset-password.ts'],
  outfile: 'dist/bundle/tools/reset-password.js',
});
await build({
  ...common,
  entryPoints: ['server/scripts/reencrypt.ts'],
  outfile: 'dist/bundle/tools/reencrypt.js',
});
await build({
  ...common,
  entryPoints: ['server/scripts/fd-snapshot.ts'],
  outfile: 'dist/bundle/tools/fd-snapshot.js',
});
await build({
  ...common,
  entryPoints: ['server/scripts/fd-unseal.ts'],
  outfile: 'dist/bundle/tools/fd-unseal.js',
});
await build({
  ...common,
  entryPoints: ['client-portal/src/index.ts'],
  outfile: 'dist/bundle/portal/portal.js',
});
await build({
  ...common,
  entryPoints: ['client-portal/scripts/provision-client.ts'],
  outfile: 'dist/bundle/portal/tools/provision.js',
});

console.log('✔ bundles written to dist/bundle/');
