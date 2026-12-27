/**
 * Task П3 follow-up (ROADMAP §4.1): proves the destination end of the new
 * `PipelineDeps.getRepoCredentials` wiring — whatever token it resolves
 * (GitHub App installation token OR the PAT fallback) reaches git.ts's
 * EXISTING, UNCHANGED credential-file mechanic exactly the way a plain PAT
 * always did. git.ts itself is not modified by this task; this is a new
 * test against its current behaviour, using a fake `Executor` (the
 * documented seam — see `Executor` in `../../lib/executor/types.ts`)
 * instead of the real local/SSH ones so the credential file's content is
 * directly observable before `withGitCredentials`' `finally` deletes it.
 */
import { describe, it, expect } from 'vitest';
import { ensureSource } from '../git.js';
import type { Executor, ExecOpts, ExecResult } from '../../lib/executor/types.js';

interface RecordedWrite {
  path: string;
  content: string;
  mode?: number;
}
interface RecordedExec {
  cmd: string;
  args: string[];
}

function fakeExecutor(hasGit: boolean) {
  const writes: RecordedWrite[] = [];
  const execs: RecordedExec[] = [];
  const executor: Executor = {
    target: 'fake',
    fileExists: async () => hasGit,
    writeFile: async (path: string, content: string, opts?: { mode?: number }) => {
      writes.push({ path, content, mode: opts?.mode });
    },
    readFile: async () => '',
    exec: async (cmd: string, args: string[], _opts?: ExecOpts): Promise<ExecResult> => {
      execs.push({ cmd, args });
      return { stdout: '', stderr: '', exitCode: 0 };
    },
    execShell: async (_script: string, _opts?: ExecOpts): Promise<ExecResult> => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
    }),
  };
  return { executor, writes, execs };
}

describe('ensureSource — credential file receives whatever token PipelineDeps.getRepoCredentials resolved', () => {
  it('an App installation token is written as x-access-token, never appears in argv, and is cleaned up', async () => {
    const { executor, writes, execs } = fakeExecutor(false);

    await ensureSource(executor, {
      repoUrl: 'https://github.com/acme/shop',
      srcDir: '/tmp/src',
      pat: 'ghs_installation_token_from_app',
      onLog: () => {},
    });

    expect(writes).toHaveLength(1);
    expect(writes[0]?.content).toBe(
      'https://x-access-token:ghs_installation_token_from_app@github.com\n',
    );
    expect(writes[0]?.mode).toBe(0o600);

    const cloneCall = execs.find((c) => c.args.includes('clone'));
    expect(cloneCall).toBeTruthy();
    // The token is referenced via credential.helper pointing at the file —
    // never spelled out in argv (same reasoning as the PAT path this always
    // protected: argv is world-readable via /proc or `ps aux`).
    expect(cloneCall!.args.join(' ')).not.toContain('ghs_installation_token_from_app');
    expect(cloneCall!.args).toContain('-c');
    expect(cloneCall!.args.some((a) => a.startsWith('credential.helper=store --file='))).toBe(true);

    // Cleanup: `rm -f <same path>` follows, best-effort.
    const rmCall = execs.find((c) => c.cmd === 'rm');
    expect(rmCall?.args).toContain(writes[0]?.path);
  });

  it("a PAT fallback token (same shape as an App token from ensureSource's point of view) behaves identically", async () => {
    const { executor, writes, execs } = fakeExecutor(true); // existing checkout -> fetch, not clone

    await ensureSource(executor, {
      repoUrl: 'https://github.com/acme/shop',
      srcDir: '/tmp/src',
      pat: 'ghp_plain_owner_pat',
      onLog: () => {},
    });

    expect(writes[0]?.content).toBe('https://x-access-token:ghp_plain_owner_pat@github.com\n');
    const fetchCall = execs.find((c) => c.args.includes('fetch'));
    expect(fetchCall!.args.join(' ')).not.toContain('ghp_plain_owner_pat');
  });

  it('no token resolved (App not configured/eligible AND no PAT) -> no credential file at all', async () => {
    const { executor, writes, execs } = fakeExecutor(false);

    await ensureSource(executor, {
      repoUrl: 'https://github.com/acme/shop',
      srcDir: '/tmp/src',
      pat: undefined,
      onLog: () => {},
    });

    expect(writes).toHaveLength(0);
    const cloneCall = execs.find((c) => c.args.includes('clone'));
    expect(cloneCall!.args).not.toContain('-c');
    expect(cloneCall!.args.some((a) => a.includes('credential.helper'))).toBe(false);
  });
});
