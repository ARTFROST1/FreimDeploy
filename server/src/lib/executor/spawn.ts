import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import type { ExecOpts, ExecResult } from './types';
import { redactSecretsInText } from '../secret-patterns';

const DEFAULT_TIMEOUT_MS = 300_000; // 5 minutes

const PEM_BEGIN = '-----BEGIN ';
const PEM_END_SUFFIX = ' PRIVATE KEY-----';

/** Linear PEM redaction. A lazy `[^]*?` regexp becomes quadratic when hostile
 * output contains many BEGIN markers without a matching END marker. */
function redactPrivateKeyBlocks(text: string): string {
  let cursor = 0;
  let output = '';
  while (cursor < text.length) {
    const begin = text.indexOf(PEM_BEGIN, cursor);
    if (begin < 0) return output + text.slice(cursor);
    const labelEnd = text.indexOf(PEM_END_SUFFIX, begin + PEM_BEGIN.length);
    if (labelEnd < 0) return output + text.slice(cursor);
    const label = text.slice(begin + PEM_BEGIN.length, labelEnd);
    if (!/^[A-Z ]*$/.test(label)) {
      output += text.slice(cursor, begin + PEM_BEGIN.length);
      cursor = begin + PEM_BEGIN.length;
      continue;
    }
    const beginMarkerEnd = labelEnd + PEM_END_SUFFIX.length;
    const endMarker = `-----END ${label} PRIVATE KEY-----`;
    const end = text.indexOf(endMarker, beginMarkerEnd);
    if (end < 0) return output + text.slice(cursor);
    output +=
      text.slice(cursor, begin) + '-----BEGIN PRIVATE KEY----- *** -----END PRIVATE KEY-----';
    cursor = end + endMarker.length;
  }
  return output;
}

/**
 * Error messages and streamed build output include command lines and arbitrary
 * child stdout, either of which may carry credentials. Strip them before the
 * text reaches logs, SSE, or the deployments table.
 *
 * Applied at EVERY sink, not just the failure path: a clone that times out
 * used to reject with an unredacted command line, and that string is surfaced
 * to CMS portal clients through `GET /api/portal/projects/:id/status` — i.e. a
 * lower-trust principal could read the platform's GitHub PAT (AUDIT C-4).
 */
export function redactSecrets(text: string): string {
  // secret-patterns.ts's set (git credential URLs, GitLab/full-GitHub tokens,
  // generic protocol://user:pass@host, api_key= assignments — task П2) is
  // ADDITIVE to the shape rules below, not a replacement for them.
  return redactSecretsInText(
    redactPrivateKeyBlocks(text)
      .replace(/Basic [A-Za-z0-9+/=]{8,}/g, 'Basic ***')
      .replace(/(github_pat_|ghp_|ghs_|gho_|ghu_|ghr_)[A-Za-z0-9_]+/g, '$1***')
      .replace(/(https?:\/\/)[^@/\s]+@/g, '$1***@')
      // AWS access key ids and secret keys
      .replace(/AKIA[0-9A-Z]{16}/g, 'AKIA***')
      .replace(/(aws_secret_access_key\s*[=:]\s*)\S+/gi, '$1***')
      // Slack / OpenAI / generic bearer tokens
      .replace(/xox[baprs]-[A-Za-z0-9-]+/g, 'xox***')
      .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-***')
      .replace(/(Authorization:\s*(?:Bearer|Basic)\s+)\S+/gi, '$1***'),
  );
}

/**
 * Builds a redactor that also masks a known set of literal secret values —
 * the only way to catch secrets that are not token-shaped (a DATABASE_URL
 * password, an API key with no recognisable prefix). Values shorter than 8
 * chars are ignored: masking those would corrupt ordinary build output.
 */
export function redactValues(values: Iterable<string>): (text: string) => string {
  const secrets = [...values].filter((v) => v && v.length >= 8).sort((a, b) => b.length - a.length);
  if (secrets.length === 0) return redactSecrets;
  return (text: string) => {
    let out = redactSecrets(text);
    for (const secret of secrets) {
      if (out.includes(secret)) out = out.split(secret).join('***');
    }
    return out;
  };
}

/**
 * Low-level local spawn shared by LocalExecutor (directly) and
 * SshExecutor (to run the local `ssh` client binary).
 */
/**
 * The only variables a child gets when `cleanEnv` is set.
 *
 * Everything else the panel holds — ENCRYPTION_KEY, SESSION_SECRET,
 * DATABASE_PATH, the FD_* paths, even PORT (which a build script could easily
 * misread as its own) — stays out.
 */
const CLEAN_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TERM', 'TZ'] as const;

function childEnv(opts?: ExecOpts): NodeJS.ProcessEnv | undefined {
  if (!opts?.env && !opts?.cleanEnv) return undefined;
  if (!opts?.cleanEnv) return { ...process.env, ...opts.env };

  const base: NodeJS.ProcessEnv = {};
  for (const key of CLEAN_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) base[key] = value;
  }
  return { ...base, ...opts.env };
}

export function spawnCollect(cmd: string, args: string[], opts?: ExecOpts): Promise<ExecResult> {
  const timeout = opts?.timeout ?? DEFAULT_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    // Cancelled before we even got here (e.g. the user hit "cancel" while a
    // prior step was still running) — reject without spawning anything.
    if (opts?.signal?.aborted) {
      reject(new Error(redactSecrets(`Command aborted: ${cmd} ${args.join(' ')}`)));
      return;
    }

    const child = spawn(cmd, args, {
      cwd: opts?.cwd,
      env: childEnv(opts),
      stdio: [opts?.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      // `detached` makes the child its own process-group leader, which is the
      // only way the timeout below can kill its DESCENDANTS too. Without it,
      // `process.kill(-pid)` would signal our own group and take down the panel.
      detached: true,
    });

    if (opts?.stdin !== undefined && child.stdin) {
      // ChildProcess does NOT forward stdio stream errors to 'error'/'close'.
      // If the group is killed (timeout or abort) while a large stdin payload
      // is still draining — a caddy-config JSON push, a build-user script —
      // the pipe closes underneath the write and throws an uncaught EPIPE
      // that takes the whole panel down. The real failure already surfaces
      // via the exit code / rejection path, so just swallow this one.
      child.stdin.on('error', () => {});
      child.stdin.write(opts.stdin);
      child.stdin.end();
    }

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    // Redact on the way OUT to the log sink, but keep stdout/stderr buffers raw:
    // callers parse them (port lists, git output) and must see exact bytes.
    const emitLog = opts?.onLog ? (line: string) => opts.onLog!(redactSecrets(line)) : undefined;

    if (emitLog && child.stdout) {
      const rl = createInterface({ input: child.stdout });
      rl.on('line', (raw) => {
        const line = raw.replace(/\r$/, ''); // pty sessions emit CRLF
        stdoutChunks.push(line);
        emitLog(line);
      });
    } else {
      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutChunks.push(chunk.toString());
      });
    }

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk.toString());
      if (emitLog) {
        emitLog(chunk.toString().trimEnd());
      }
    });

    // One settle, whatever happens. Both the timeout and the 'close' handler can
    // fire, and a second reject on an already-settled promise would be silently
    // swallowed — which is how the real bug below hid.
    let settled = false;

    /**
     * Kill the whole process GROUP.
     *
     * `child.kill()` signals only the direct child. `git ls-remote` spawns
     * `git-remote-https`, which inherits our stdout/stderr pipes and
     * survives its parent. Node emits 'close' only once the process has
     * exited AND every stdio stream is closed, so a surviving grandchild
     * keeps the promise pending indefinitely — which is exactly why both the
     * timeout and abort paths below reject WITHOUT waiting for 'close'.
     *
     * This was found by CI: the C-4 regression test timed out against a
     * blackholed IP, while passing locally through the failure path instead.
     * In production it meant a hung `git clone` or `npm install` never failed
     * — no error, no rollback, a deployment stuck until the panel restarted.
     */
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Group already gone, or no permission — fall back to the direct child.
        child.kill('SIGKILL');
      }
    };

    // Every settlement path (timeout, abort, 'error', 'close') must run this
    // exactly once. Missing it on the timeout path specifically used to leave
    // `onAbort` attached to the caller's (deployment-lifetime) AbortSignal
    // after a step timed out — retaining the child and its full
    // stdout/stderr buffers for as long as the signal lives, plus a
    // MaxListenersExceededWarning once a few steps had timed out on the same
    // signal. Relying on 'close' to clean up isn't an option: that is
    // precisely the event a surviving grandchild can suppress forever (see
    // killGroup's doc comment).
    const cleanup = () => {
      clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onAbort);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      killGroup();

      // MUST be redacted: args may carry a credential, and this message
      // reaches deployments.error → SSE → the portal status route (AUDIT C-4).
      reject(
        new Error(redactSecrets(`Command timed out after ${timeout}ms: ${cmd} ${args.join(' ')}`)),
      );
    }, timeout);

    // Same unconditional-reject shape as the timeout above, triggered by
    // cancellation instead of a deadline. `{ once: true }` plus `cleanup()`
    // (called from every settlement path) mean this listener never outlives
    // the command it was attached to.
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killGroup();
      reject(new Error(redactSecrets(`Command aborted: ${cmd} ${args.join(' ')}`)));
    };
    opts?.signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      cleanup();
      if (settled) return;
      settled = true;
      reject(new Error(`Failed to execute ${cmd}: ${err.message}`));
    });

    child.on('close', (code) => {
      cleanup();
      if (settled) return; // timed out or aborted already — that rejection stands
      settled = true;

      const exitCode = code ?? 1;
      const stdout = stdoutChunks.join(opts?.onLog ? '\n' : '');
      const stderr = stderrChunks.join('');

      if (exitCode !== 0 && !opts?.allowNonZero) {
        const lastLines = stderr.trim().split('\n').slice(-20).join('\n');
        reject(
          new Error(
            redactSecrets(
              `Command failed (exit ${exitCode}): ${cmd} ${args.join(' ')}\n${lastLines}`,
            ),
          ),
        );
        return;
      }

      resolve({ stdout, stderr, exitCode });
    });
  });
}

/**
 * ─── Streaming a command's stdout, byte for byte (§3.20) ────────────────────
 *
 * `spawnCollect` decodes stdout to a string and joins it in memory. That is
 * right for every panel-authored command whose output is text and small — and
 * wrong for exactly one thing: a `pg_dump -Fc` archive, which is binary and
 * arbitrarily large. The old dump path worked around the decoding by
 * base64-encoding on the host, which fixed the bytes but kept the WHOLE archive
 * (plus its 33% larger base64 form) in the panel's heap.
 *
 * Here nothing is decoded and nothing is accumulated: `stdout` is the child's
 * own pipe, handed to the caller to consume at whatever rate the HTTP response
 * drains. Back-pressure therefore works — a slow client slows `pg_dump` down
 * instead of filling memory.
 *
 * stderr IS collected (it is diagnostics, and the caller needs it to explain a
 * failure) but CAPPED: a command that fails by printing forever must not be a
 * second way to exhaust memory.
 */
export interface StreamedExec {
  /** The child's raw stdout. Never decoded, never redacted — these are bytes. */
  stdout: Readable;
  /**
   * Resolves once the child is gone: its exit code and the (capped) stderr.
   * Never rejects — a failed spawn surfaces as a non-zero code with the reason
   * in `stderr`, so callers have ONE place to look.
   */
  done: Promise<{ exitCode: number; stderr: string }>;
  /** Kill the whole process group (the same mechanism the timeout uses). */
  cancel(): void;
}

const STREAM_STDERR_CAP = 64 * 1024;

export function spawnStream(cmd: string, args: string[], opts?: ExecOpts): StreamedExec {
  const timeout = opts?.timeout ?? DEFAULT_TIMEOUT_MS;

  const child = spawn(cmd, args, {
    cwd: opts?.cwd,
    env: childEnv(opts),
    stdio: [opts?.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    // Same reason as spawnCollect: only a process-group leader can have its
    // DESCENDANTS killed, and over SSH the descendant is the whole remote side.
    detached: true,
  });

  if (opts?.stdin !== undefined && child.stdin) {
    child.stdin.on('error', () => {});
    child.stdin.write(opts.stdin);
    child.stdin.end();
  }

  const killGroup = (): void => {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  };

  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderr.length < STREAM_STDERR_CAP) stderr += chunk.toString();
  });

  const done = new Promise<{ exitCode: number; stderr: string }>((resolve) => {
    let settled = false;
    const settle = (exitCode: number, extra = ''): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode, stderr: redactSecrets(stderr + extra) });
    };

    const timer = setTimeout(() => {
      killGroup();
      settle(124, `\nCommand timed out after ${timeout}ms`);
    }, timeout);

    const onAbort = (): void => {
      killGroup();
      settle(125, '\nCommand aborted');
    };
    opts?.signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => settle(1, `\nFailed to execute ${cmd}: ${err.message}`));
    // 'close', not 'exit': 'exit' can fire while stdout still has buffered data,
    // and a caller that reads `exitCode` as "there is nothing more coming" would
    // then truncate the tail of a perfectly good archive.
    child.on('close', (code) => settle(code ?? 1));
  });

  return { stdout: child.stdout!, done, cancel: killGroup };
}

/** POSIX single-quote escaping: safe to embed in a shell command line */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
