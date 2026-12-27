import { join } from 'node:path';

/**
 * Root of the panel's runtime assets (templates/, and — in a bundle — the
 * directory holding server.js, migrations/, ui/dist).
 *
 * Two worlds:
 *  - tsx dev/prod-from-source: this file lives at server/src/lib, assets at
 *    server/src/templates → default `join(import.meta.dirname, '..')`.
 *  - bundled tarball: server.js sits at /opt/frostdeploy/current with
 *    templates/ beside it; the systemd unit sets FD_ASSET_DIR to that dir.
 */
export function assetDir(): string {
  return process.env.FD_ASSET_DIR ?? join(import.meta.dirname, '..');
}

export function templatePath(name: string): string {
  return join(assetDir(), 'templates', name);
}
