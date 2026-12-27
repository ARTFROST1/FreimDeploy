// End-to-end: the real agent against a REAL restic repository on local disk.
//
// No network and no S3: `RESTIC_REPOSITORY=<tmpdir>/repo` exercises the same
// code path (init, lock, pack, index, snapshot, restore) that the S3 backend
// sits behind. What this proves and the stubbed tests cannot: that the argv the
// agent builds is one restic actually accepts, that the exclusions really keep
// the live database out of the snapshot, and that a single file can be pulled
// back out of it.
//
// Skipped, loudly, when restic is not installed — a developer's Mac has none.
// CI installs the pinned binary (build/vendor-pins.sh).
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  HAS_RESTIC,
  HAS_SQLITE3,
  makeProject,
  makeSandbox,
  runAgent,
  writeConf,
  writeEnv,
  type Sandbox,
} from './backup-fixtures.js';

const RUN = HAS_RESTIC && HAS_SQLITE3;

describe.skipIf(!RUN)('fd-backup — e2e against a real restic repository', () => {
  let box: Sandbox;
  let repo: string;
  let liveDb: string;

  const restic = (...args: string[]) =>
    spawnSync('restic', ['-r', repo, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        RESTIC_PASSWORD_FILE: join(box.etc, 'repo-password-sites'),
        RESTIC_CACHE_DIR: join(box.state, 'cache'),
      },
      timeout: 120_000,
    });

  beforeAll(() => {
    box = makeSandbox({ realRestic: true });
    repo = join(box.root, 'repo');
    liveDb = makeProject(box, 'site-a');
    writeFileSync(join(box.etc, 'repo-password-sites'), 'e2e-repository-password\n');
    writeConf(box, 'sites', `SITES_ROOT=${box.srv}\n`);
    // No RESTIC_PASSWORD_FILE here: it is not a settable key (SEC-1). The agent
    // defaults it to CONF_DIR/repo-password-sites, which we wrote above.
    writeEnv(box, 'sites', `RESTIC_REPOSITORY=${repo}\n`);
  });

  afterAll(() => {
    rmSync(box.root, { recursive: true, force: true });
  });

  it('initialises the repository and takes the first snapshot', () => {
    const r = runAgent(box, ['sites']);

    expect(r.status, r.stderr).toBe(0);
    const snapshots = restic('snapshots', '--json');
    expect(snapshots.status, snapshots.stderr).toBe(0);
    const parsed = JSON.parse(snapshots.stdout) as { tags: string[] }[];
    expect(parsed).toHaveLength(1);
    expect(parsed[0].tags.sort()).toEqual(['fd', 'instance:sites']);
  }, 120_000);

  it('put the STAGED database in the snapshot and left the live one out', () => {
    const ls = restic('ls', 'latest');
    expect(ls.status, ls.stderr).toBe(0);

    expect(ls.stdout).toContain('/db/site-a/shared/data/site.db');
    expect(ls.stdout).toContain('/manifest.json');
    // The live file and its sidecars are excluded — see spec §9.1 for what a
    // byte-copy of an open SQLite database is worth.
    expect(ls.stdout).not.toContain(liveDb);
    expect(ls.stdout).not.toContain(`${liveDb}-wal`);
    // Excluded by default: the code is in git.
    expect(ls.stdout).not.toContain('/releases/');
    // Not excluded: the site's env file is exactly what a restore needs.
    expect(ls.stdout).toContain('/shared/.env');
  }, 120_000);

  it('takes a second snapshot without re-initialising anything', () => {
    const r = runAgent(box, ['sites']);

    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toMatch(/trying restic init/);
    const parsed = JSON.parse(restic('snapshots', '--json').stdout) as unknown[];
    expect(parsed).toHaveLength(2);

    const summary = JSON.parse(readFileSync(join(box.state, 'last-sites.json'), 'utf8'));
    expect(summary.ok).toBe(true);
    expect(summary.restic_summary.snapshot_id).toMatch(/^[0-9a-f]{8,}$/);
  }, 120_000);

  it('restores one database out of the snapshot, and it opens', () => {
    // The whole point of the subsystem, reduced to one assertion.
    const target = join(box.root, 'restored');
    const staged = JSON.parse(readFileSync(join(box.state, 'last-sites.json'), 'utf8')).db[0]
      .path as string;

    const ls = restic('ls', 'latest');
    const inSnapshot = ls.stdout.split('\n').find((l) => l.endsWith(`/${staged}`)) as string;
    expect(inSnapshot, 'staged database not found in the snapshot listing').toBeTruthy();

    const r = restic('restore', 'latest', '--target', target, '--include', inSnapshot);
    expect(r.status, r.stderr).toBe(0);

    const restored = join(target, inSnapshot);
    const check = spawnSync('sqlite3', [restored, 'PRAGMA quick_check; SELECT count(*) FROM t'], {
      encoding: 'utf8',
    });
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout.trim().split('\n')).toEqual(['ok', '3']);
  }, 120_000);
});

describe.skipIf(RUN)('fd-backup — e2e (skipped)', () => {
  it('is skipped because restic or sqlite3 is missing on this machine', () => {
    // A visible, self-explaining skip: a silently empty file reads as "tested".
    expect(HAS_RESTIC && HAS_SQLITE3).toBe(false);
  });
});
