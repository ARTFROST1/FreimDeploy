// Wiring test for the vendor binary supply chain (restic + sqlite3 CLI),
// stage-3 backups plan, Задача 1 (docs/superpowers/plans/2026-08-15-backups-stage3-agent.md).
//
// This does NOT download anything or run build/fetch-vendor.sh -- it only
// checks that the pieces are wired together correctly:
//   - build/vendor-pins.sh exists and defines all four required pins, with
//     SHA256 values in hex format, plus the fifth pin SQLITE_YEAR;
//   - build/assemble.sh references the vendor staging step (so a future edit
//     can't silently drop it);
//   - .github/workflows/release.yml calls build/fetch-vendor.sh before
//     assembling the tarball (so the release job can't ship without it).
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Pulls `NAME="value"` (or bare `NAME=value`) out of shell source. Quoted
 * form is tried first so a trailing `# comment` on the same line (allowed
 * after the closing quote) isn't swallowed into the captured value.
 */
function shellVar(source: string, name: string): string | null {
  const quoted = source.match(new RegExp(`^${name}="([^"]*)"`, 'm'));
  if (quoted) return quoted[1];
  const bare = source.match(new RegExp(`^${name}=(\\S+)`, 'm'));
  return bare ? bare[1] : null;
}

describe('vendor supply chain wiring (restic + sqlite3)', () => {
  const pins = read('build/vendor-pins.sh');

  it('vendor-pins.sh defines all four required pins', () => {
    for (const name of [
      'RESTIC_VERSION',
      'RESTIC_SHA256_AMD64',
      'SQLITE_VERSION',
      // BKP-F4: sqlite3 больше не берётся готовым бинарём (тот был слинкован
      // с glibc сборочной машины sqlite.org и не запускался на Debian 12) —
      // вендорится ОФИЦИАЛЬНАЯ АМАЛЬГАМАЦИЯ и собирается статически.
      'SQLITE_AMALGAMATION_SHA3',
    ]) {
      expect(shellVar(pins, name), `${name} missing from build/vendor-pins.sh`).not.toBeNull();
      expect(shellVar(pins, name), `${name} is empty in build/vendor-pins.sh`).not.toBe('');
    }
  });

  it('RESTIC_VERSION and SQLITE_VERSION look like dotted version numbers', () => {
    const versionRe = /^\d+\.\d+\.\d+$/;
    expect(shellVar(pins, 'RESTIC_VERSION')).toMatch(versionRe);
    expect(shellVar(pins, 'SQLITE_VERSION')).toMatch(versionRe);
  });

  it('RESTIC_SHA256_AMD64 and SQLITE_AMALGAMATION_SHA3 are 64 hex chars', () => {
    expect(shellVar(pins, 'RESTIC_SHA256_AMD64')).toMatch(HEX64);
    expect(shellVar(pins, 'SQLITE_AMALGAMATION_SHA3')).toMatch(HEX64);
  });

  // Fifth pin, beyond the four required ones: sqlite.org files each release
  // under a year-numbered directory that isn't derivable from SQLITE_VERSION
  // (see build/vendor-pins.sh's own comment), so the year has to be pinned
  // too or build/fetch-vendor.sh can't build the download URL at all.
  it('SQLITE_YEAR is defined and looks like a year', () => {
    expect(
      shellVar(pins, 'SQLITE_YEAR'),
      'SQLITE_YEAR missing from build/vendor-pins.sh',
    ).not.toBeNull();
    expect(shellVar(pins, 'SQLITE_YEAR')).toMatch(/^\d{4}$/);
  });

  it('build/assemble.sh stages vendor binaries and never downloads them itself', () => {
    const assemble = read('build/assemble.sh');
    expect(assemble).toMatch(/build\/vendor/);
    // Fail-closed: assemble must tell the operator to run fetch-vendor.sh,
    // not silently skip vendoring or reach the network.
    expect(assemble).toMatch(/fetch-vendor\.sh/);
    expect(assemble).not.toMatch(/curl|wget/);
  });

  it('build/fetch-vendor.sh sources the pins and verifies both binaries', () => {
    const fetchVendor = read('build/fetch-vendor.sh');
    expect(fetchVendor).toMatch(/vendor-pins\.sh/);
    expect(fetchVendor).toMatch(/RESTIC_SHA256_AMD64/);
    expect(fetchVendor).toMatch(/SQLITE_AMALGAMATION_SHA3/);
  });

  it('release.yml fetches vendor binaries before assembling the tarball', () => {
    const workflow = read('.github/workflows/release.yml');
    const fetchIdx = workflow.indexOf('fetch-vendor.sh');
    const assembleIdx = workflow.indexOf('build/assemble.sh');
    expect(fetchIdx, 'release.yml never calls build/fetch-vendor.sh').toBeGreaterThan(-1);
    expect(assembleIdx, 'release.yml never calls build/assemble.sh').toBeGreaterThan(-1);
    expect(
      fetchIdx,
      'fetch-vendor.sh must run BEFORE build/assemble.sh in release.yml',
    ).toBeLessThan(assembleIdx);
  });
});
