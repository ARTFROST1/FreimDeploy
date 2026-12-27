import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RESTART_EXIT_CODE } from '../../lib/restart.js';

/**
 * Restoring a backup asked the process to exit so the next boot could swap the
 * staged database in. It exited with 0 — and the unit declares
 * `Restart=on-failure`, for which systemd does not restart a clean exit. So the
 * documented recovery path put the panel into `inactive (dead)` while the UI
 * said "Server will restart". The contract between the exit code and the unit
 * is what makes restore work at all, so it is asserted here in both directions.
 */
const ROOT = resolve(import.meta.dirname, '../../../..');

describe('restart contract', () => {
  // Only the tarball unit is left: `scripts/frostdeploy.service` was the
  // source-install unit, and its only installer (`scripts/install.sh`) was a
  // dead v1 remnant, so both were removed. This is the unit that actually
  // ships and runs on hosts.
  it('scripts/dist/frostdeploy.service forces a restart on the restart exit code', () => {
    const text = readFileSync(resolve(ROOT, 'scripts/dist/frostdeploy.service'), 'utf8');
    expect(text).toMatch(new RegExp(`^RestartForceExitStatus=${RESTART_EXIT_CODE}$`, 'm'));
  });

  it('the backup restore route uses requestRestart, not a bare process.exit', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../backups.ts'), 'utf8');
    expect(src).toMatch(/requestRestart\(/);
    expect(src).not.toMatch(/process\.exit/);
  });
});
