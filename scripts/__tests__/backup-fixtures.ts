// Shared fixtures for the fd-backup / fd-backup-config shell tests.
//
// These tests run the REAL scripts with a real shell — the same approach the
// pipeline e2e tests take (server/src/pipeline/__tests__/deploy-pipeline.e2e.test.ts):
// real files in a tmpdir, and only the parts that need root or a network are
// replaced by recorded PATH stubs.
//
// Not a *.test.ts file on purpose: vitest collects `scripts/__tests__/*.test.ts`,
// so this module is imported, never run as a suite.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '..', '..');
export const FD_BACKUP = join(ROOT, 'scripts', 'fd-backup');
export const FD_BACKUP_CONFIG = join(ROOT, 'scripts', 'fd-backup-config');

/** Absolute path of a binary, or null when it is not installed. */
export function which(bin: string): string | null {
  const r = spawnSync('sh', ['-c', `command -v ${bin} || true`], { encoding: 'utf8' });
  const out = r.stdout.trim();
  return out === '' ? null : out;
}

export const HAS_RESTIC = which('restic') !== null;
export const HAS_SQLITE3 = which('sqlite3') !== null;
export const HAS_PYTHON3 = which('python3') !== null;
// flock(1) is util-linux, i.e. Linux-only. Every host this agent ships to has
// it; a developer's Mac does not, hence the stub below.
export const HAS_FLOCK = which('flock') !== null;
export const CAN_LOCK = HAS_FLOCK || HAS_PYTHON3;

function writeExec(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

/**
 * A stand-in for flock(1) covering exactly the one form the agent uses,
 * `flock -n <fd>`: take the lock on an INHERITED descriptor and exit.
 *
 * That is not a simplification of what util-linux does — it is what it does.
 * flock(2) locks belong to the open file description, which parent and child
 * share through the inherited descriptor, so the lock outlives this process
 * and is released when the agent finally closes the fd. Same semantics, same
 * failure mode when the lock is already held (exit 1).
 */
function flockStub(): string {
  return `#!/bin/sh
[ "$1" = "-n" ] || { echo "test flock stub: only 'flock -n <fd>' is supported" >&2; exit 64; }
exec python3 -c 'import fcntl, sys
try:
    fcntl.flock(int(sys.argv[1]), fcntl.LOCK_EX | fcntl.LOCK_NB)
except OSError:
    sys.exit(1)' "$2"
`;
}

/**
 * Recording restic stub. Logs the subcommand of every call and behaves as the
 * scenario asks:
 *   FAKE_RESTIC_NO_REPO=1  `snapshots` fails, so the agent must run `init`
 *   FAKE_RESTIC_FAIL=<n>   `backup` fails with that exit code
 */
function resticStub(logPath: string): string {
  return `#!/bin/sh
cmd=""
last=""
for a in "$@"; do
  case "$a" in
    backup|init|snapshots) [ -z "$cmd" ] && cmd="$a" ;;
  esac
  last="$a"
done
echo "$cmd $*" >> "${logPath}"
# The agent always passes the staging directory LAST. Copying it here is the
# only way a test can look inside: the agent's EXIT trap wipes staging on every
# path, which is itself one of the properties under test.
if [ "$cmd" = "backup" ] && [ -n "\${FAKE_RESTIC_KEEP:-}" ]; then
  cp -R "$last" "\${FAKE_RESTIC_KEEP}"
fi
case "$cmd" in
  snapshots) [ -n "\${FAKE_RESTIC_NO_REPO:-}" ] && exit 1; exit 0 ;;
  init) exit 0 ;;
  backup)
    [ -n "\${FAKE_RESTIC_SLEEP:-}" ] && sleep "\${FAKE_RESTIC_SLEEP}"
    if [ -n "\${FAKE_RESTIC_FAIL:-}" ]; then
      echo "Fatal: unable to open repository" >&2
      exit "\${FAKE_RESTIC_FAIL}"
    fi
    echo '{"message_type":"status","percent_done":0.5}'
    echo '{"message_type":"summary","files_new":7,"snapshot_id":"deadbeef"}'
    exit 0 ;;
esac
exit 0
`;
}

export interface Sandbox {
  root: string;
  bin: string;
  etc: string;
  state: string;
  srv: string;
  resticLog: string;
  env: NodeJS.ProcessEnv;
}

/** A throwaway host layout: conf dir, state dir, project root and a stub PATH. */
export function makeSandbox(opts: { realRestic?: boolean } = {}): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'fd-backup-test-'));
  const bin = join(root, 'bin');
  const etc = join(root, 'etc');
  const state = join(root, 'state');
  const srv = join(root, 'srv');
  for (const d of [bin, etc, state, srv]) mkdirSync(d, { recursive: true });

  const resticLog = join(root, 'restic.log');
  writeFileSync(resticLog, '');
  if (!opts.realRestic) writeExec(join(bin, 'restic'), resticStub(resticLog));
  if (!HAS_FLOCK) writeExec(join(bin, 'flock'), flockStub());

  return {
    root,
    bin,
    etc,
    state,
    srv,
    resticLog,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      FD_BACKUP_CONF_DIR: etc,
      FD_BACKUP_STATE_DIR: state,
      // Deliberately non-existent: the agent must fall back to PATH for the
      // vendored binaries, which is how the stubs above get picked up.
      FD_BACKUP_LIB_DIR: join(root, 'no-such-lib'),
    },
  };
}

export function runAgent(
  box: Sandbox,
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
): SpawnSyncReturns<string> {
  return spawnSync('bash', [FD_BACKUP, ...args], {
    encoding: 'utf8',
    env: { ...box.env, ...extraEnv },
    timeout: 60_000,
  });
}

export function runConfigHelper(
  confDir: string,
  args: string[],
  stdin: string,
  extraEnv: NodeJS.ProcessEnv = {},
): SpawnSyncReturns<string> {
  return spawnSync('bash', [FD_BACKUP_CONFIG, ...args], {
    encoding: 'utf8',
    input: stdin,
    env: { ...process.env, FD_BACKUP_CONFIG_DIR: confDir, ...extraEnv },
    timeout: 30_000,
  });
}

/** Creates a WAL-mode SQLite database with one row, using the sqlite3 CLI. */
export function makeSqliteDb(path: string, rows = 1): void {
  const inserts = Array.from({ length: rows }, (_, i) => `INSERT INTO t VALUES('r${i}');`).join('');
  const r = spawnSync('sqlite3', [path, `PRAGMA journal_mode=WAL; CREATE TABLE t(v);${inserts}`], {
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`sqlite3 setup failed: ${r.stderr}`);
}

/** Sets up <srv>/<slug>/shared/data with a database, the way a site looks. */
export function makeProject(box: Sandbox, slug: string, dbName = 'site.db'): string {
  const dataDir = join(box.srv, slug, 'shared', 'data');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(box.srv, slug, 'releases', '20260815'), { recursive: true });
  writeFileSync(join(box.srv, slug, 'shared', '.env'), 'SECRET=1\n');
  const db = join(dataDir, dbName);
  makeSqliteDb(db, 3);
  return db;
}

export function writeConf(box: Sandbox, instance: string, body: string): void {
  writeFileSync(join(box.etc, `${instance}.conf`), body);
}

export function writeEnv(box: Sandbox, instance: string, body: string): void {
  writeFileSync(join(box.etc, `${instance}.env`), body);
}
