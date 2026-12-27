import type { Executor } from '../lib/executor/index.js';

/**
 * Running a project's install/build under its OWN unprivileged user.
 *
 * WHY. `npm install` and `npm run build` execute code from the repository and
 * from every one of its transitive dependencies. Until this, they ran as the
 * panel's service account, and on the live host that meant — measured, not
 * assumed:
 *
 *   read /opt/frostdeploy/.env  → YES, i.e. ENCRYPTION_KEY
 *   read the panel database     → YES
 *   read the portal env         → YES
 *   reach the Caddy admin socket→ YES
 *
 * One compromised npm dependency in ANY deployed project was enough to decrypt
 * every SSH key and GitHub token the platform holds. No privilege escalation
 * involved; the build simply already had everything.
 *
 * The Caddy line is worth noticing on its own: closing the admin API's TCP port
 * and moving it to a group-owned socket put the PANEL user in the `caddy` group
 * — and since builds ran as the panel user, builds followed it through the new
 * door. Isolating the build is what actually shuts that.
 *
 * SHAPE. Three root-helper calls around the build:
 *   1. fd-create-user <user>                    — create it (idempotent)
 *   2. fd-create-user --build-own <user> <dir>  — hand the release dir over
 *   3. …build runs via fd-run-build…
 *   4. fd-create-user --build-reclaim …         — hand it back
 *
 * Step 4 is not tidiness. `rm -rf` of an old release needs write permission on
 * every subdirectory, and the panel is not in the project's group — leave the
 * tree owned by the build user and release pruning breaks on the next deploy.
 */

/**
 * A build user must be a PROJECT user, not merely a syntactically valid account.
 *
 * validateUnixUser() in unix-user.ts checks only the shape (`^[a-z_][a-z0-9_-]*$`),
 * which `root`, `caddy` and `frostdeploy` all satisfy — a test caught exactly
 * that. Handing a release tree to, or running a build as, an existing system
 * account would defeat the whole point, so the `fd-` prefix is required here.
 *
 * fd-run-build and fd-create-user enforce the same rule in code; this is the
 * near side of that fence, so a bad name never even reaches sudo.
 */
const BUILD_USER_RE = /^fd-[a-z0-9][a-z0-9-]{0,28}$/;

/**
 * Тот же вопрос, что у `validateBuildUser`, но заданный ЗАРАНЕЕ и без броска.
 *
 * Нужен вызывающему, который умеет обойтись без изолированного запуска и обязан
 * решить это ДО попытки: шаг миграций (`runMigrations` в deploy-pipeline.ts)
 * идёт под учёткой сервиса, а она бывает не персональной — проект может быть
 * пришпилен к своему `runUser`, и тогда изоляция для него недоступна в
 * принципе. Ловить исключение, чтобы узнать это, значило бы отличать «нельзя,
 * работай иначе» от настоящего отказа по тексту сообщения.
 */
export function isBuildUserName(user: string): boolean {
  return BUILD_USER_RE.test(user);
}

function validateBuildUser(user: string): void {
  if (!BUILD_USER_RE.test(user)) {
    throw new Error(
      `Refusing "${user}" as a build user: expected a per-project account matching ${BUILD_USER_RE}`,
    );
  }
}

function buildHelper(): string {
  // Overridable only for the e2e stubs; sudoers pins the real path.
  return process.env.FD_BUILD_HELPER || '/usr/local/lib/frostdeploy/fd-run-build';
}

function userHelper(): string {
  return process.env.FD_USER_HELPER || '/usr/local/lib/frostdeploy/fd-create-user';
}

/**
 * Whether this target can isolate builds.
 *
 * Checked on the TARGET at run time rather than assumed, for the same reason the
 * Caddy admin transport is: a fleet updates one host at a time, and a host whose
 * harden-host.sh predates fd-run-build must keep deploying rather than fail.
 * Falling back is a security regression, so the caller LOGS it — silently
 * degrading to the old behaviour is how a hardening quietly stops applying.
 */
export async function buildIsolationAvailable(executor: Executor): Promise<boolean> {
  const result = await executor.exec('test', ['-x', buildHelper()], { allowNonZero: true });
  return result.exitCode === 0;
}

/**
 * Whether this deploy has anything to isolate at all.
 *
 * Isolation exists to contain code that RUNS during the deploy — a package
 * manager's lifecycle scripts and the build command. A deploy where every
 * service declares `build.command: null` and `build.install: "none"` (the plain
 * HTML case in doc/FROSTDEPLOY-JSON.md) executes neither, so creating a unix
 * account and walking the release tree twice with `chown -R` buys nothing.
 *
 * It also costs: user creation is the single most environment-dependent step in
 * the pipeline (root helper → sudo → useradd → /etc), and it was taking down
 * static deploys that never needed a user in the first place.
 *
 * Deliberately conservative — `install: "auto"` counts as "something may run",
 * because whether a lockfile exists is only known on the target.
 */
export function buildIsolationNeeded(
  services: ReadonlyArray<{ buildCommand: string | null; install: string }>,
): boolean {
  return services.some((s) => s.buildCommand !== null || s.install !== 'none');
}

/** Give the build user ownership of the release directory for the build. */
export async function takeBuildOwnership(
  executor: Executor,
  user: string,
  releaseDir: string,
): Promise<void> {
  validateBuildUser(user);
  await executor.exec('sudo', [userHelper(), '--build-own', user, releaseDir]);
}

/**
 * Hand the release directory back to the panel.
 *
 * MUST run even when the build failed: a tree left owned by the build user
 * cannot be pruned, so a failed deploy would poison every later one.
 */
export async function releaseBuildOwnership(
  executor: Executor,
  user: string,
  releaseDir: string,
): Promise<void> {
  validateBuildUser(user);
  await executor.exec('sudo', [userHelper(), '--build-reclaim', user, releaseDir]);
}

/**
 * Best-effort: make sure nothing survives under the build user once a deploy
 * is cancelled (task П2, closes ROADMAP §3.10).
 *
 * WHY THIS EXISTS. `runAsBuildUser` feeds the build script over stdin, which
 * means the remote ssh invocation runs WITHOUT a pty (`-tt`). Aborting a
 * deploy kills the LOCAL ssh client's process group (spawn.ts), but without
 * a pty sshd does not HUP the remote side — with ControlMaster the remote
 * TCP session even survives the local client's death. The remote build then
 * keeps running until its next write to the now-closed stdout (SIGPIPE),
 * which for a long silent phase (Astro image optimisation was the motivating
 * case) can be minutes of CPU burned on someone else's server after the
 * panel already reported "Деплой отменён". See ssh.ts's `run()` for the
 * full write-up of the pty-vs-stdin asymmetry.
 *
 * Calls `fd-run-build --build-kill <user>`. NOT a bare `pkill -u <user>`
 * (review finding F1, CRITICAL): the build-user and the project's RUNTIME
 * user are the SAME account (docs/build-isolation.md §1), so a bare pkill
 * would also kill the live running site — `Restart=on-failure` does not
 * restart a unit after a clean SIGTERM exit. The helper discriminates by
 * cgroup, and by the UNIT rather than the slice (QA F-3, 2026-08-28): it
 * signals PIDs that sit in the helper's OWN cgroup — the panel's unit when
 * the panel and the project share a host, the ssh session scope when they
 * do not — and never PIDs belonging to some other systemd service unit,
 * `fd-*.service` least of all. The earlier "everything under
 * `system.slice` is protected" rule made this call a no-op on a same-host
 * deploy: the build inherits the panel's own cgroup there, so it was
 * protected along with the runtime and burned CPU for minutes after the
 * panel reported "Деплой отменён" (`found=2 killed=0 skipped_unit=2` on the
 * live stand). See the comment above `--build-kill` in
 * `scripts/fd-run-build`. Exit 0 even when nothing was running (that IS the
 * goal: nothing left under this user's build session, not "we killed
 * something").
 *
 * Caller contract (deploy-pipeline.ts): call this BEFORE handing anything
 * back to the panel (`finishDepSlots`/`finishBuildIsolation`) — reclaiming a
 * slot or the release dir while the build might still be writing into it
 * races an ownership handoff against a live writer (pipeline.md invariant
 * 10) — and ONLY when the deploy's cancellation came from an actual user
 * cancel (`cancelSignal.reason === CANCEL_REASON_USER`, not merely
 * `.aborted`): the same signal also aborts when a stale handler is
 * superseded by a fresh one registering under the same deploymentId, and
 * that is not a request to kill anything (see cancel-registry.ts).
 *
 * NEVER throws: called from deploy-pipeline's abort handling, which must not
 * let a kill failure mask (or delay past its own timeout) the cancellation
 * itself. Short timeout so a hung root helper cannot block abort either.
 */
export async function killBuildProcesses(
  executor: Executor,
  user: string,
  opts?: { timeout?: number; onLog?: (line: string) => void },
): Promise<void> {
  validateBuildUser(user);
  try {
    // No allowNonZero: a non-zero exit here (helper validation failure, real
    // pkill error) should land in the SAME catch as a transport failure —
    // both are "best-effort kill did not confirm success", logged the same
    // way, never rethrown.
    await executor.exec('sudo', [buildHelper(), '--build-kill', user], {
      timeout: opts?.timeout ?? 10_000,
    });
  } catch (err) {
    opts?.onLog?.(
      `⚠ Could not confirm build processes for ${user} were killed (best-effort, ignored): ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export interface RunAsBuildUserOpts {
  cwd: string;
  env?: Record<string, string>;
  timeout?: number;
  onLog?: (line: string) => void;
  /**
   * Deploy cancellation. Aborting kills the whole process GROUP (spawn.ts),
   * which is what actually matters here: the direct child is `sudo`, and the
   * install/build command the user wants to stop is two levels below it.
   * Killing only the child would leave `npm install` running as the build user
   * with nobody waiting for it.
   */
  signal?: AbortSignal;
}

/**
 * Same shape the helper enforces (`fd-run-build`'s env-name check). Duplicated
 * on purpose, near side of the fence: a bad name must never even reach sudo.
 */
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The build environment, framed for STDIN (QA F-2).
 *
 *   FD-ENV-V1 <count>\n
 *   NAME=VALUE\0NAME=VALUE\0…            (exactly <count> entries)
 *   <the build script, to the end of stdin>
 *
 * WHY A FRAME AND NOT ARGV. Env values used to ride in the helper's argv, and
 * the doc comment right above this function only ever worried about `ps`.
 * Measured on the live host 2026-08-28: sudo also writes its own argv to the
 * JOURNAL, so a project variable marked "в сборку" landed in
 * `journalctl -u frostdeploy` verbatim —
 *
 *   sudo[117890]: frostdeploy : (command continued) … QA_LEAK_TOKEN=qa-leak-canary-8842
 *
 * That is strictly worse than the documented `ps` risk: the journal is on
 * disk, survives reboots, and travels into log exports and backups. The
 * panel's own masking was never the problem — `deployment_logs` shows `***`.
 *
 * WHY NUL-DELIMITED AND COUNT-PREFIXED. A value is arbitrary owner text (a PEM
 * key, JSON, Russian prose) and used to reach the build byte-exact as one argv
 * element; the frame has to keep that. NUL is the one byte a value cannot
 * contain (execve could not have carried it either), so it is the delimiter,
 * and the count means the helper knows exactly where the script starts without
 * looking for a sentinel a value could imitate. Everything stays inside a
 * single stdin write — no second channel, no temp file on the target.
 */
export function encodeBuildEnvFrame(env?: Record<string, string>): string {
  const entries = Object.entries(env ?? {});
  let frame = `FD-ENV-V1 ${entries.length}\n`;
  for (const [name, value] of entries) {
    if (!ENV_NAME_RE.test(name)) {
      throw new Error(
        `Refusing "${name}" as a build env variable: expected a name matching ${ENV_NAME_RE}`,
      );
    }
    if (value.includes('\0')) {
      throw new Error(
        `Refusing build env variable "${name}": the value contains a NUL byte, which is the ` +
          `frame delimiter (and which execve could not have carried either)`,
      );
    }
    frame += `${name}=${value}\0`;
  }
  return frame;
}

/**
 * A helper that predates the `--env-stdin` contract.
 *
 * It reads `--env-stdin` as the build-user name and dies on its own USER_RE
 * check — before it touches the filesystem, creates anything or runs a single
 * line of the build. That is what makes retrying with the legacy argv form
 * safe: nothing ran, so nothing runs twice. The current helper never emits
 * this token in a failure message (its own frame errors talk about "env
 * frame"), so the signature cannot be produced by a NEW helper failing.
 */
function isPreEnvStdinHelper(result: { stdout: string; stderr: string }): boolean {
  // Сверяемся с ЦЕЛЫМ сообщением старого хелпера, а не с одним токеном
  // `--env-stdin`. Вывод сюда попадает вместе со stdout самой сборки, а он
  // произвольный: проект, который печатает этот флаг (например, собирается
  // сам FrostDeploy) и при этом падает, иначе вызвал бы лишний повторный
  // прогон всей сборки. Строка ниже — дословный `die` из USER_RE-проверки
  // хелпера ДО задачи F-2 (scripts/fd-run-build), подставленный
  // `--env-stdin`, который тот прочитал как имя пользователя.
  return `${result.stderr}\n${result.stdout}`.includes("refusing build user '--env-stdin'");
}

/**
 * Run a shell script as the project's build user.
 *
 * The script AND the build environment travel over STDIN, never in argv: a
 * build command comes from project config and env values can be secrets the
 * owner opted into the build, while argv is visible in `ps` to every account
 * on the host AND is written to the journal by sudo itself — the same
 * reasoning that moved the GitHub PAT off the git command line.
 */
export async function runAsBuildUser(
  executor: Executor,
  user: string,
  script: string,
  opts: RunAsBuildUserOpts,
): Promise<void> {
  validateBuildUser(user);
  const frame = encodeBuildEnvFrame(opts.env);
  const result = await executor.exec('sudo', [buildHelper(), '--env-stdin', user, opts.cwd], {
    stdin: `${frame}${script}`,
    timeout: opts.timeout,
    onLog: opts.onLog,
    signal: opts.signal,
    allowNonZero: true,
  });
  if (result.exitCode === 0) return;

  // ─── Разъезд версий панели и хелпера ──────────────────────────────────────
  //
  // Парк обновляется по одному хосту — та же причина, по которой существует
  // buildIsolationAvailable. Панель новее хелпера: деградируем ГРОМКО (как и
  // на отсутствующем хелпере), а не роняем деплой на каждом необновлённом
  // сервере. Панель старше хелпера: новый хелпер продолжает понимать старый
  // контракт с env в argv, поэтому этот случай вообще не требует кода.
  if (isPreEnvStdinHelper(result)) {
    const envArgs = Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`);
    // Предупреждение печатается на КАЖДОМ откате, а не только там, где есть
    // что утечь (ROADMAP §6.21). Выпилить эту ветку можно ровно тогда, когда
    // маркер «старше панели» перестанет появляться в логах парка, — а значит
    // молчаливый откат обесценивает сам критерий: проект без переменных
    // сборки на необновлённом хосте уходил в старый контракт бесшумно, и
    // «в логах чисто» переставало что-либо значить. Строка идёт в `onLog`,
    // то есть в `deployment_logs` и в SSE (deploy-pipeline.ts), а не в stderr
    // процесса панели: искать её владелец будет именно в логе деплоя.
    opts.onLog?.(
      `⚠ fd-run-build на этом хосте старше панели и не умеет принимать env по stdin. ` +
        (envArgs.length > 0
          ? `Значения переменных сборки уедут в argv sudo и оттуда в journald. `
          : `Переменных сборки тут нет, так что утекать нечему — но хост всё равно необновлён. `) +
        `Перезапусти harden-host.sh на этом хосте (QA F-2).`,
    );
    const legacy = await executor.exec('sudo', [buildHelper(), user, opts.cwd, ...envArgs], {
      stdin: script,
      timeout: opts.timeout,
      onLog: opts.onLog,
      signal: opts.signal,
      allowNonZero: true,
    });
    if (legacy.exitCode === 0) return;
    throw new Error(
      `Build step failed (exit ${legacy.exitCode}): ${legacy.stderr || legacy.stdout}`.trim(),
    );
  }

  throw new Error(
    `Build step failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`.trim(),
  );
}
