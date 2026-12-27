import type { Readable } from 'node:stream';

export interface ExecOpts {
  cwd?: string;
  env?: Record<string, string>;
  timeout?: number;
  /** Streamed line-by-line output (stdout + stderr) */
  onLog?: (line: string) => void;
  /** When true, a non-zero exit code resolves instead of rejecting */
  allowNonZero?: boolean;
  /** Piped to the child's stdin */
  stdin?: string;
  /**
   * Do NOT inherit the panel's process environment — pass only a minimal base
   * (PATH/HOME/LANG/TERM) plus `env`.
   *
   * Set this for anything that executes repository content. The panel runs with
   * ENCRYPTION_KEY and SESSION_SECRET in its environment (systemd
   * EnvironmentFile), and the local executor spreads `process.env` into every
   * child — so `npm run build` for any project received the key that decrypts
   * every SSH key and GitHub token in the database. A malicious dependency
   * needed no privilege escalation at all, just `process.env.ENCRYPTION_KEY`.
   *
   * Default is inherit, so existing call sites (systemctl, git, curl — all
   * panel-authored commands) are unaffected.
   */
  cleanEnv?: boolean;
  /**
   * Cancels the command in flight. On abort, the whole process GROUP is
   * killed the same way `timeout` does (see the :85-160 comments in
   * spawn.ts) — `process.kill(-pid, 'SIGKILL')` — so a descendant the direct
   * child spawned (e.g. `git-remote-https`) dies too, not just the child
   * itself. A signal that is already aborted rejects immediately, before
   * anything is spawned.
   */
  signal?: AbortSignal;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Host-agnostic execution transport. Everything the deploy pipeline does to
 * a server — run commands, read/write files — goes through this interface,
 * so the pipeline is identical for the local host and remote SSH servers.
 */
/**
 * A running command whose stdout the caller consumes itself (§3.20).
 *
 * Structurally identical to `spawn.ts`'s `StreamedExec` and declared here so
 * this file stays the contract: the interface below is what the pipeline talks
 * to, and it must not import a transport's internals to describe itself.
 */
export interface ExecStream {
  /** Raw bytes. Never decoded — the one caller today is a binary pg_dump archive. */
  stdout: Readable;
  /** The exit code and (capped) stderr, once the child is gone. Never rejects. */
  done: Promise<{ exitCode: number; stderr: string }>;
  cancel(): void;
}

export interface Executor {
  /** Argv-style execution (no shell interpretation of args) */
  exec(cmd: string, args: string[], opts?: ExecOpts): Promise<ExecResult>;
  /**
   * Argv-style execution whose stdout is STREAMED instead of collected (§3.20).
   *
   * OPTIONAL, and the optionality is the honest part. Both real transports
   * implement it, and for the same reason: each one already spawns a LOCAL
   * child process (`bash` for the local host, the `ssh` client for a remote
   * one), so "hand the caller that child's stdout" means the same thing on both
   * paths and the bytes are the child's, undecoded, either way.
   *
   * `GuardedExecutor` (guest servers, retired 2026-08-13) deliberately does NOT
   * implement it: its whole job is to inspect and refuse commands, and a
   * streaming pass-through would be a second door past that inspection. Callers
   * must therefore keep a non-streaming fallback — see `dumpDatabase` versus
   * `openDatabaseDump` in `server/src/services/database-service.ts`.
   */
  execStream?(cmd: string, args: string[], opts?: ExecOpts): ExecStream;
  /** Shell execution — supports '&&', pipes, redirects */
  execShell(script: string, opts?: ExecOpts): Promise<ExecResult>;
  writeFile(path: string, content: string, opts?: { mode?: number }): Promise<void>;
  readFile(path: string): Promise<string>;
  fileExists(path: string): Promise<boolean>;
  /** Human-readable target for logs, e.g. "local" or "deploy@1.2.3.4" */
  readonly target: string;
}
