import { randomBytes } from 'node:crypto';
import type { Executor } from '../lib/executor/index.js';

const GITHUB_URL_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(?:\.git)?$/;
const SHA_RE = /^[0-9a-f]{40}$/;

/**
 * Git operations on the TARGET server via Executor.
 *
 * Auth: the PAT is handed to git through a short-lived credential FILE, never
 * on the command line.
 *
 * Why not `-c http.extraHeader=...` (what v2 did until AUDIT MED "PAT on the
 * command line"): every argument ends up in the process table. On the control
 * plane AND on the managed server, `ps aux` / `/proc/<pid>/cmdline` is
 * world-readable, so any co-tenant site user could scrape the platform-wide
 * token during a deploy — base64 is not encryption.
 *
 * The credential file is written via `Executor.writeFile`, which streams
 * content over stdin, so the secret never appears in argv on either side. The
 * file is mode 0600 and removed in a `finally`.
 */
const GIT_CRED_DIR = '/tmp';

async function withGitCredentials<T>(
  executor: Executor,
  pat: string | undefined,
  fn: (configArgs: string[]) => Promise<T>,
): Promise<T> {
  if (!pat) return fn([]);

  // Path is server-generated and shell-safe; no user input reaches it.
  const credPath = `${GIT_CRED_DIR}/.fd-git-cred-${randomBytes(12).toString('hex')}`;
  await executor.writeFile(credPath, `https://x-access-token:${pat}@github.com\n`, {
    mode: 0o600,
  });
  try {
    // `store --file=<path>` resolves to `git-credential-store --file=<path>`.
    return await fn(['-c', `credential.helper=store --file=${credPath}`]);
  } finally {
    // Best-effort: never mask a real deploy failure with a cleanup error.
    try {
      await executor.exec('rm', ['-f', credPath], { allowNonZero: true });
    } catch {
      /* ignore */
    }
  }
}

export function validateRepoUrl(repoUrl: string): void {
  if (!GITHUB_URL_RE.test(repoUrl)) {
    throw new Error('Invalid repository URL: only GitHub HTTPS URLs are supported');
  }
}

export function validateSha(sha: string): void {
  if (!SHA_RE.test(sha)) {
    throw new Error(`Invalid commit SHA: ${sha}`);
  }
}

export async function ensureSource(
  executor: Executor,
  opts: {
    repoUrl: string;
    srcDir: string;
    pat?: string;
    onLog?: (line: string) => void;
    /**
     * Deploy cancellation. A clone of a large repository is the FIRST place a
     * deploy spends real time, so it must be interruptible or "cancel" would do
     * nothing for the first few minutes. The credential file is still removed:
     * withGitCredentials' cleanup sits in a `finally` that the abort rejection
     * passes straight through.
     */
    signal?: AbortSignal;
  },
): Promise<void> {
  validateRepoUrl(opts.repoUrl);
  const hasGit = await executor.fileExists(`${opts.srcDir}/.git`);
  await withGitCredentials(executor, opts.pat, async (authConfig) => {
    if (hasGit) {
      await executor.exec('git', [...authConfig, 'fetch', 'origin', '--prune'], {
        cwd: opts.srcDir,
        timeout: 300_000,
        onLog: opts.onLog,
        signal: opts.signal,
      });
    } else {
      await executor.exec('git', [...authConfig, 'clone', opts.repoUrl, opts.srcDir], {
        timeout: 300_000,
        onLog: opts.onLog,
        signal: opts.signal,
      });
    }
  });
}

export async function checkoutSha(
  executor: Executor,
  srcDir: string,
  sha: string,
  opts: { signal?: AbortSignal } = {},
): Promise<void> {
  validateSha(sha);
  await executor.exec('git', ['checkout', '--force', sha], { cwd: srcDir, signal: opts.signal });
}

export async function readRepoFile(
  executor: Executor,
  srcDir: string,
  relPath: string,
): Promise<string | null> {
  const path = `${srcDir}/${relPath}`;
  if (!(await executor.fileExists(path))) return null;
  return executor.readFile(path);
}
