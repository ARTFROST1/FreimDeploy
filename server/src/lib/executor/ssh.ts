import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Executor, ExecOpts, ExecResult, ExecStream } from './types';
import { spawnCollect, spawnStream, shellQuote } from './spawn';

export interface SshTarget {
  host: string;
  port: number;
  user: string;
  /** Path to the decrypted private key file (mode 0600), managed by the factory */
  privateKeyPath: string;
  /** Dedicated file containing the owner-confirmed host key. */
  knownHostsPath: string;
  /** Stable per-server/fingerprint namespace: prevents reusing a pre-pin master. */
  controlId?: string;
}

const MUX_DIR = join(homedir(), '.frostdeploy', 'mux');
const MUX_PERSIST = '300s';
const CONNECT_TIMEOUT = '10';
/**
 * Через сколько ssh признаёт канал мёртвым: `ALIVE_INTERVAL × ALIVE_COUNT_MAX`
 * = 30 секунд.
 *
 * Число выбрано не «на глазок», а из ГОНКИ, которая у нас была проиграна.
 * Раньше стоял `ServerAliveInterval=20` БЕЗ `ServerAliveCountMax`, то есть
 * умолчание 3 — обрыв замечался через 60 с. А самая длинная наша команда
 * ждёт 45 с (скан сервера, `server-scanner.ts`). Значит при обрыве связи
 * первым всегда срабатывал НАШ таймаут, и его текст —
 * «Command timed out after 45000ms: ssh -tt -o LogLevel=ERROR …» — не
 * попадает в `RETRYABLE_SSH_PATTERNS`. Ретрай, который тут же ниже написан
 * ровно для этого случая, не включался НИ РАЗУ: он ждал сообщения
 * «timeout, server not responding», которое ssh не успевал произнести.
 *
 * Владелец увидел это 2026-09-04 на странице проекта: стена ssh-опций вместо
 * «сервер не ответил», при живом сервере (те же команды сканера, замеренные
 * поимённо, отрабатывают за 2 секунды).
 *
 * Теперь ssh сдаётся за 30 с — раньше любого нашего таймаута, — говорит
 * «timeout, server not responding», и обрыв становится тем, чем и является:
 * поводом переподключиться, а не отказом.
 *
 * Три пробы, а не одна: одиночная потеря пакета на прыгающем VPN не должна
 * рвать живое соединение.
 */
const ALIVE_INTERVAL = '10';
const ALIVE_COUNT_MAX = '3';

/**
 * SSH-transport retry (task П2). Scoped ONLY to read-only probes —
 * `fileExists`/`readFile` below, passed as `io.retryable` — never to
 * `exec`/`execShell`/`writeFile`: those run project build commands, and a
 * command whose connection dropped mid-run may already have partially
 * executed remotely, so retrying it is not safe in general (adapted from
 * coolify's SshRetryable trait, which retries whole commands — that
 * assumption does not hold here; ROADMAP §3.10's cancellation-kill covers
 * the "did it actually keep running" half of that gap instead).
 *
 * `fileExists`/`readFile` are the natural anchor for "first contact with the
 * target": `ensureSource` in git.ts calls `executor.fileExists(...)` as the
 * very first executor call of a deploy, before ControlMaster has any
 * connection to reuse — so this is where a fresh connection's transient
 * failure is actually encountered, without needing a separate connect/probe
 * phase this transport does not otherwise have.
 */
const CONNECT_MAX_ATTEMPTS = 3;
/**
 * `min(base * 2^n, max)` — base/max are read from the environment on EVERY
 * call (not cached as module-level constants at import time): a test that
 * sets `FD_SSH_RETRY_BASE_MS` in `beforeAll` would otherwise be too late —
 * ESM import statements are hoisted, so the module (and any top-level
 * `const` reading `process.env`) evaluates before a test file's own
 * `beforeAll` ever runs.
 */
function retryDelayMs(attempt: number): number {
  const base = Number(process.env.FD_SSH_RETRY_BASE_MS ?? 2000);
  const max = Number(process.env.FD_SSH_RETRY_MAX_MS ?? 30_000);
  return Math.min(base * 2 ** attempt, max);
}

/**
 * Transient SSH-transport failures worth retrying. Adapted from coolify
 * (Apache-2.0): `isRetryableSshError` in
 * `_research/coolify/app/Traits/SshRetryable.php`. Deliberately narrower in
 * two ways:
 *
 *   - dropped the auth-shaped patterns from that list ("Authentication
 *     failed", "Too many authentication failures", "Host key verification
 *     failed", "Permission denied, please try again") — retrying those does
 *     not help (the credential or host key is not going to become valid on
 *     attempt 2) and could paper over a real MITM/lockout signal instead of
 *     surfacing it;
 *   - dropped the bare "SSH command failed with exit code: 255" catch-all.
 *     `ssh` exits 255 on EVERY transport-level failure, transient or not
 *     (including the auth ones just excluded), so treating exit 255 alone as
 *     retryable would make every one of those retryable too. The specific
 *     messages below already imply exit 255 when they fire; the exit code
 *     is checked structurally where it matters instead (fileExists's
 *     resolved-255 branch in `run()` below).
 */
const RETRYABLE_SSH_PATTERNS = [
  'kex_exchange_identification',
  'ssh_exchange_identification',
  'connection reset by peer',
  'connection reset by',
  'connection refused',
  'connection timed out',
  'connection closed by remote host',
  'connection closed unexpectedly',
  'bad file descriptor',
  'broken pipe',
  'no route to host',
  'network is unreachable',
  'network is down',
  'host is down',
  'no buffer space available',
  'received disconnect from',
  'disconnected from',
  'lost connection',
  'timeout, server not responding',
  'cannot assign requested address',
  'operation timed out',
  'remote host closed connection',
];

/**
 * Отказ транспорта — человеку, а команду — в подробности (PLT-F24).
 *
 * Живьём это выглядело так: владелец открыл страницу проекта и получил
 * «Command timed out after 45000ms: ssh -tt -o LogLevel=ERROR -o BatchMode=yes
 * -o StrictHostKeyChecking=yes … -i /var/lib/frostdeploy/.frostdeploy/
 * keys/<id>.key …» — сорок строк ssh-опций вместо одной фразы. Из этого не
 * следует ни что делать, ни даже что случилось: сервер выключен? сеть? ключ?
 *
 * Первая строка теперь называет причину и хост; исходная команда остаётся
 * ниже, потому что для разбора она нужна. Сообщение уезжает в
 * `deployments.error` → SSE → статус в портале, поэтому оно уже прошло
 * `redactSecrets` в spawn.ts — здесь мы только добавляем текст перед ним.
 */
function humanizeSshError(err: unknown, target: string): unknown {
  if (!(err instanceof Error)) return err;
  const msg = err.message;
  const host = target.replace(/^ssh:/, '');

  let lead: string | null = null;
  if (/^Command timed out after/.test(msg)) {
    lead = `Сервер ${host} не ответил вовремя. Проверьте, что он включён и доступен по SSH.`;
  } else if (isTransientSshError(err)) {
    lead = `Не удалось соединиться с сервером ${host} по SSH — связь оборвалась.`;
  } else if (/permission denied|authentication failed|host key verification/i.test(msg)) {
    lead = `Сервер ${host} отклонил ключ панели. Переподключите сервер или проверьте authorized_keys.`;
  }
  if (!lead) return err;

  const wrapped = new Error(`${lead}\n\nПодробности: ${msg}`);
  wrapped.stack = err.stack;
  return wrapped;
}

function isTransientSshError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return RETRYABLE_SSH_PATTERNS.some((p) => msg.includes(p));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function logRetry(target: string, attempt: number, maxAttempts: number, reason: string): number {
  const delayMs = retryDelayMs(attempt);
  // Operational visibility for a transport retry, not a deploy-log line:
  // fileExists/readFile carry no onLog, and the very first call of a deploy
  // (ensureSource's fileExists probe) may fire before ControlMaster has any
  // connection to reuse, i.e. before there is anywhere else to put this
  // (same console.warn convention as server/src/index.ts and
  // server/src/lib/caddy.ts).
  console.warn(
    `[ssh-retry] ${target}: attempt ${attempt + 1}/${maxAttempts} failed (${reason}), ` +
      `retrying in ${delayMs}ms`,
  );
  return delayMs;
}

/** SSH options shared by exec and rsync — everything except the user@host target. */
function sshOptionArgs(ssh: SshTarget): string[] {
  if (!ssh.knownHostsPath) {
    throw new Error('SSH host key is not verified; refusing to create an unpinned connection');
  }
  const hostKeyOptions = [
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    `UserKnownHostsFile=${ssh.knownHostsPath}`,
    '-o',
    'GlobalKnownHostsFile=/dev/null',
  ];
  return [
    '-o',
    'LogLevel=ERROR',
    '-o',
    'BatchMode=yes',
    '-o',
    ...hostKeyOptions,
    '-o',
    `ConnectTimeout=${CONNECT_TIMEOUT}`,
    '-o',
    'ControlMaster=auto',
    '-o',
    `ControlPath=${join(MUX_DIR, `${ssh.controlId ?? 'legacy'}-%C`)}`,
    '-o',
    `ControlPersist=${MUX_PERSIST}`,
    '-o',
    `ServerAliveInterval=${ALIVE_INTERVAL}`,
    '-o',
    `ServerAliveCountMax=${ALIVE_COUNT_MAX}`,
    '-i',
    ssh.privateKeyPath,
    '-p',
    String(ssh.port),
  ];
}

/**
 * Push a local directory to a remote path over SSH via rsync (control plane →
 * server). Used by the GUEST deploy path: the site is built on the control
 * plane, then its output is copied into the foreign docroot.
 *
 * By default this OVERLAYS files and does NOT delete anything already in the
 * docroot (AUDIT T1.5): a foreign per-domain docroot commonly holds files the
 * hoster owns — a default index, `.well-known/acme-challenge` used for cert
 * renewal, etc. `--delete` would silently wipe them. Pass `mirror:true` for an
 * exact mirror; even then `.well-known` is preserved.
 */
export async function rsyncPush(
  ssh: SshTarget,
  localDir: string,
  remoteDir: string,
  opts?: {
    onLog?: (line: string) => void;
    timeout?: number;
    mirror?: boolean;
    extraArgs?: string[];
    signal?: AbortSignal;
  },
): Promise<void> {
  const sshCmd = ['ssh', ...sshOptionArgs(ssh)].join(' ');
  const src = localDir.replace(/\/?$/, '/'); // trailing slash: copy contents, not the dir
  const dest = `${ssh.user}@${ssh.host}:${remoteDir.replace(/\/?$/, '/')}`;
  const mirror = opts?.mirror ? ['--delete', '--exclude=.well-known'] : [];
  // -s (--secluded-args): the remote path is NOT re-parsed by a remote shell,
  // so metacharacters in the docroot can't inject commands on the far side.
  const args = ['-azs', ...mirror, ...(opts?.extraArgs ?? []), '-e', sshCmd, src, dest];
  await spawnCollect('rsync', args, {
    onLog: opts?.onLog,
    timeout: opts?.timeout ?? 300_000,
    signal: opts?.signal,
  });
}

/**
 * Executes commands on a remote host over SSH using the system `ssh` binary.
 *
 * Connection multiplexing (ControlMaster) keeps one TCP+auth session per
 * server alive for MUX_PERSIST, so each command costs ~20ms instead of a
 * full handshake. (Pattern borrowed from Coolify's SshMultiplexingHelper.)
 */
export class SshExecutor implements Executor {
  readonly target: string;

  constructor(private readonly ssh: SshTarget) {
    this.target = `${ssh.user}@${ssh.host}`;
  }

  /** Exposed for unit tests */
  buildSshArgs(): string[] {
    return [...sshOptionArgs(this.ssh), `${this.ssh.user}@${this.ssh.host}`];
  }

  /**
   * Remote command string for exec(): every argument is shell-quoted, so the
   * remote shell performs no interpretation — argv semantics over SSH.
   */
  private buildRemoteCommand(cmd: string, args: string[], opts?: ExecOpts): string {
    const parts: string[] = [];
    if (opts?.cwd) parts.push(`cd ${shellQuote(opts.cwd)} &&`);
    for (const [key, value] of Object.entries(opts?.env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`Invalid environment variable name: ${key}`);
      }
      parts.push(`${key}=${shellQuote(value)}`);
    }
    parts.push([cmd, ...args].map(shellQuote).join(' '));
    return parts.join(' ');
  }

  private async run(
    remoteCommand: string,
    opts?: ExecOpts,
    io?: { pty?: boolean; retryable?: boolean },
  ): Promise<ExecResult> {
    // pty (-tt): sshd closes the channel when the session leader exits, even
    // if an install postinstall script left a daemon holding stdout (npm
    // install used to hang until timeout without this). Never used when data
    // flows through stdin (writeFile, caddy /load) or must stay byte-exact
    // (readFile) — a pty would echo stdin and rewrite \n to \r\n.
    const usePty = io?.pty ?? opts?.stdin === undefined;
    const sshArgs = [...(usePty ? ['-tt'] : []), ...this.buildSshArgs(), '--', remoteCommand];
    // Only fileExists/readFile pass io.retryable — see the module comment
    // above CONNECT_MAX_ATTEMPTS for why exec/execShell/writeFile never do.
    const maxAttempts = io?.retryable ? CONNECT_MAX_ATTEMPTS : 1;
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        // Deliberately NOT forwarding `env`/`cleanEnv`: they describe the REMOTE
        // command's environment, which execShell exports inside the remote shell.
        // Here they would apply to the local `ssh` client instead — and a remote
        // shell never inherits the panel's environment anyway, so the leak
        // cleanEnv exists to stop (ENCRYPTION_KEY reaching a build) is a
        // local-executor problem only.
        //
        // `signal` DOES forward, but what it achieves REMOTELY depends on the
        // transport, and the two cases are not equally strong:
        //
        //  - pty paths (`-tt`, i.e. everything without `stdin` — the git steps
        //    among them): aborting kills the local `ssh` client process group
        //    (spawnCollect's usual mechanism), sshd closes the channel the
        //    instant its local end drops, and the remote command's process
        //    group gets HUP. Nothing remote is left running.
        //  - stdin paths (no `-tt` — notably the hardened build runner, which
        //    feeds the build script over stdin, pipeline/build-user.ts): the
        //    remote side is not HUPped. With ControlMaster the TCP session even
        //    survives the client's death. The remote build dies on its NEXT
        //    WRITE to the closed stdout (SIGPIPE), so a long SILENT phase —
        //    Astro image optimization is the motivating example — can keep
        //    burning CPU on the host after the panel already reported the
        //    deploy cancelled. Best-effort, not a guarantee.
        //
        // The stdin-path gap above is closed at the pipeline level, not
        // here: `killBuildProcesses` (server/src/pipeline/build-user.ts)
        // calls a dedicated helper verb (`fd-run-build --build-kill`, a
        // cgroup-filtered kill — NOT a bare `pkill -u`, see that file's doc
        // comment for why) on an actual user cancel, before the build
        // isolation handback (ROADMAP §3.10, task П2).
        const result = await spawnCollect('ssh', sshArgs, {
          timeout: opts?.timeout,
          onLog: opts?.onLog,
          allowNonZero: opts?.allowNonZero,
          stdin: opts?.stdin,
          signal: opts?.signal,
        });

        // With allowNonZero (fileExists's only caller), spawnCollect RESOLVES
        // rather than rejects even when ssh never reached the target at all
        // (exit 255) — that flag exists to turn the REMOTE command's own
        // nonzero (test -e: file missing, exit 1) into a plain boolean, not
        // an exception. A transport failure therefore surfaces HERE as a
        // resolved 255, not as a caught error, so it needs its own retry
        // check — the catch block below never sees it.
        if (
          io?.retryable &&
          opts?.allowNonZero &&
          result.exitCode === 255 &&
          attempt < maxAttempts - 1 &&
          isTransientSshError(result.stderr)
        ) {
          lastError = new Error(`ssh exited 255: ${result.stderr.trim()}`);
          const delayMs = logRetry(this.target, attempt, maxAttempts, result.stderr.trim());
          await sleep(delayMs);
          continue;
        }

        if (usePty) {
          return {
            ...result,
            stdout: result.stdout.replaceAll('\r\n', '\n').replaceAll('\r', ''),
            stderr: result.stderr.replaceAll('\r\n', '\n').replaceAll('\r', ''),
          };
        }
        return result;
      } catch (err) {
        lastError = err;
        const willRetry = io?.retryable && isTransientSshError(err) && attempt < maxAttempts - 1;
        if (!willRetry) throw humanizeSshError(err, this.target);
        const reason = err instanceof Error ? err.message : String(err);
        const delayMs = logRetry(this.target, attempt, maxAttempts, reason);
        await sleep(delayMs);
      }
    }
    throw humanizeSshError(lastError, this.target);
  }

  exec(cmd: string, args: string[], opts?: ExecOpts): Promise<ExecResult> {
    return this.run(this.buildRemoteCommand(cmd, args, opts), opts);
  }

  /**
   * §3.20. Streams the REMOTE command's stdout by streaming the LOCAL `ssh`
   * client's — which is why this transport can support it at all: from Node's
   * point of view both executors spawn a child process, and the only difference
   * is which binary.
   *
   * **Never `-tt` here, and that is load-bearing.** A pty echoes stdin and
   * rewrites `\n` as `\r\n`; on a binary `pg_dump -Fc` archive that is silent
   * corruption — a file `pg_restore` opens and then fails to finish. Same
   * reason `readFile` above asks for `pty: false`. Without a pty, stdout and
   * stderr also stay separate channels, so diagnostics cannot end up inside the
   * archive.
   *
   * No retry, deliberately: `run`'s retry only ever covered read-only probes,
   * and re-running a dump that already streamed half of itself to the client
   * would splice two archives together.
   */
  execStream(cmd: string, args: string[], opts?: ExecOpts): ExecStream {
    const sshArgs = [...this.buildSshArgs(), '--', this.buildRemoteCommand(cmd, args, opts)];
    return spawnStream('ssh', sshArgs, {
      timeout: opts?.timeout,
      signal: opts?.signal,
      stdin: opts?.stdin,
    });
  }

  execShell(script: string, opts?: ExecOpts): Promise<ExecResult> {
    // The script itself is intentionally shell-interpreted remotely;
    // cwd/env are applied inside the same bash -c invocation.
    const prefix: string[] = [];
    if (opts?.cwd) prefix.push(`cd ${shellQuote(opts.cwd)} &&`);
    for (const [key, value] of Object.entries(opts?.env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`Invalid environment variable name: ${key}`);
      }
      prefix.push(`export ${key}=${shellQuote(value)};`);
    }
    const wrapped = `bash -c ${shellQuote(`${prefix.join(' ')} ${script}`)}`;
    return this.run(wrapped, opts);
  }

  async writeFile(path: string, content: string, opts?: { mode?: number }): Promise<void> {
    const mode = (opts?.mode ?? 0o644).toString(8);
    const quoted = shellQuote(path);
    const dir = shellQuote(path.substring(0, path.lastIndexOf('/')) || '/');
    const template = shellQuote(`${path}.tmp.XXXXXX`);
    // Create the temporary inode atomically with a private umask. The previous
    // predictable `<path>.tmp` followed planted symlinks and was briefly
    // world-readable before chmod, which is fatal for env files and Git PATs.
    // GNU mv -T replaces a destination symlink; it never writes through it.
    // Content still travels over stdin, so it never enters argv.
    await this.run(
      `mkdir -p ${dir} && umask 077 && tmp=$(mktemp -- ${template}) && ` +
        `trap 'rm -f -- "$tmp"' EXIT && cat > "$tmp" && chmod ${mode} "$tmp" && ` +
        `mv -fT -- "$tmp" ${quoted} && trap - EXIT`,
      { stdin: content },
    );
  }

  async readFile(path: string): Promise<string> {
    // retryable: a plain `cat` is read-only and idempotent — see the module
    // comment above CONNECT_MAX_ATTEMPTS.
    const result = await this.run(`cat ${shellQuote(path)}`, undefined, {
      pty: false,
      retryable: true,
    });
    return result.stdout;
  }

  async fileExists(path: string): Promise<boolean> {
    // retryable: same reasoning as readFile, and this is also the FIRST
    // executor call of most deploys (git.ts's ensureSource probes `.git`
    // before anything else runs) — i.e. exactly the "establishing the
    // connection" moment a transient failure is most likely to land on.
    const result = await this.run(
      `test -e ${shellQuote(path)}`,
      { allowNonZero: true },
      { retryable: true },
    );
    return result.exitCode === 0;
  }
}
