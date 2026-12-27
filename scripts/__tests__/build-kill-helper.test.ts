// fd-run-build --build-kill <fd-user> — task П2 (закалка), closes ROADMAP
// §3.10: guaranteed kill of whatever a cancelled deploy's build left running
// under its per-project unix user.
//
// NOT a bare `pkill -u <fd-user>` (review finding F1, CRITICAL): the
// build-user and the RUNTIME-user of a project are the SAME account
// (docs/build-isolation.md §1 — the site's systemd unit runs
// `User=fd-<project>`), and `Restart=on-failure` does not restart a unit
// after a clean SIGTERM exit. A bare pkill would kill the live site along
// with the abandoned build. The discriminator is cgroup — and, since QA F-3
// (2026-08-28), the concrete UNIT rather than the slice: a PID that sits in
// the helper's OWN cgroup (the panel's unit when the panel and the project
// share a host, the ssh session scope when they do not) is the build and is
// signalled; any OTHER `*.service` is somebody's systemd unit and is not;
// `fd-*.service` — the project's own runtime unit — never is, under any
// circumstances. Protecting the whole of `system.slice`, as the first cut
// did, silently made the kill a no-op on a same-host deploy: the build
// inherits the panel's cgroup there. Both halves are proven below.
//
// The primary verb of fd-run-build (running the build itself) stays
// unconditionally root-required. --build-kill gets its own narrow, test-only
// bypass (FD_BUILD_KILL_SANDBOX) so this file can exercise the real script's
// argument validation and cgroup filter without root — and, critically,
// without ever calling `kill` on a real PID: fabricated test PIDs could
// otherwise collide with unrelated live processes on the CI runner. Under
// the sandbox, the helper reads its PID list from FD_BUILD_KILL_PIDS_CMD,
// its cgroup files from under FD_BUILD_KILL_PROC_ROOT, and records
// "would-signal" PIDs into FD_BUILD_KILL_TEST_LOG instead of calling `kill`
// at all — see the comment above `--build-kill` in scripts/fd-run-build for
// why none of that is reachable from a real (root) invocation.
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const HELPER = resolve(import.meta.dirname, '..', 'fd-run-build');

let sandbox: string;
let procRoot: string;
let testLog: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'fd-build-kill-'));
  procRoot = join(sandbox, 'proc');
  testLog = join(sandbox, 'signalled.log');
  mkdirSync(procRoot, { recursive: true });
  writeFileSync(testLog, '');
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

/** Writes a fake /proc/<pid>/cgroup with the given content. */
function fakeProc(pid: number | string, cgroupContent: string): void {
  const dir = join(procRoot, String(pid));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'cgroup'), cgroupContent);
}

/**
 * Writes the fake `/proc/self/cgroup` — the cgroup of the HELPER itself, i.e.
 * of the process tree the build was spawned from (QA F-3).
 *
 * Not having one at all is a real case too (an unreadable /proc/self/cgroup),
 * and it must degrade to the conservative pre-F-3 rule, so tests that care
 * about that simply do not call this.
 */
function fakeSelfProc(cgroupContent: string): void {
  const dir = join(procRoot, 'self');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'cgroup'), cgroupContent);
}

function signalledPids(): string[] {
  return readFileSync(testLog, 'utf8').split('\n').filter(Boolean);
}

function run(
  args: string[],
  opts?: { pids?: (number | string)[] },
): { status: number | null; stdout: string; stderr: string } {
  const pidsCmd = opts?.pids ? `printf '%s\\n' ${opts.pids.join(' ')}` : undefined;
  const r = spawnSync('bash', [HELPER, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      FD_BUILD_KILL_SANDBOX: '1',
      ...(pidsCmd ? { FD_BUILD_KILL_PIDS_CMD: pidsCmd } : {}),
      FD_BUILD_KILL_PROC_ROOT: procRoot,
      FD_BUILD_KILL_TEST_LOG: testLog,
    },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('fd-run-build --build-kill', () => {
  it('refuses to run without root when the sandbox var is not set', () => {
    const r = spawnSync('bash', [HELPER, '--build-kill', 'fd-someproj'], { encoding: 'utf8' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/must run as root/);
  });

  it('rejects a slug that does not match the fd-<project> shape', () => {
    const r = run(['--build-kill', 'not-fd-prefixed'], { pids: [] });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/refusing build user/);
  });

  it('rejects the wrong argument count', () => {
    expect(run(['--build-kill'], { pids: [] }).status).not.toBe(0);
    expect(run(['--build-kill', 'fd-a', 'fd-b'], { pids: [] }).status).not.toBe(0);
  });

  it('exits 0 and signals nothing when the build user has no processes at all', () => {
    const r = run(['--build-kill', 'fd-someproj'], { pids: [] });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('found=0 killed=0 skipped_unit=0');
    expect(signalledPids()).toEqual([]);
  });

  // The core of F1: the systemd-unit PID must NEVER be signalled, even
  // though it belongs to the same fd-<project> account as the build.
  it('signals a session-scope build PID but NEVER a systemd-unit PID (system.slice)', () => {
    fakeProc(111, '0::/system.slice/fd-someproj.service\n'); // the LIVE SITE unit
    fakeProc(222, '0::/user.slice/user-1000.slice/session-3.scope\n'); // the build's own ssh session

    const r = run(['--build-kill', 'fd-someproj'], { pids: [111, 222] });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('found=2 killed=1 skipped_unit=1');
    const signalled = signalledPids();
    expect(signalled).toContain('222');
    expect(signalled).not.toContain('111');
  });

  it('protects ANY PID under system.slice, not just ones literally named after the project', () => {
    // A neighbour daemon happens to run under the same account in this test
    // fixture — the filter must key on the cgroup, not on matching the
    // project's own unit name.
    fakeProc(333, '0::/system.slice/some-other.service\n');

    const r = run(['--build-kill', 'fd-someproj'], { pids: [333] });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('found=1 killed=0 skipped_unit=1');
    expect(signalledPids()).toEqual([]);
  });

  it('signals a PID whose cgroup file is unreadable/gone — a race with a dying process is not a protected case', () => {
    // PID 444 was never created under procRoot at all (simulates the process
    // having already exited between listing and the cgroup read).
    const r = run(['--build-kill', 'fd-someproj'], { pids: [444] });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('found=1 killed=1 skipped_unit=0');
    expect(signalledPids()).toContain('444');
  });

  it('accepts a slug at the long end of the shared USER_RE (32 chars total)', () => {
    const longSlug = `fd-${'a'.repeat(29)}`; // fd- (3) + 29 = 32, matches USER_RE
    expect(longSlug.length).toBe(32);
    const r = run(['--build-kill', longSlug], { pids: [] });
    expect(r.status).toBe(0);
  });
});

/**
 * QA F-3 (живой прогон 2026-08-28): отмена деплоя пометила деплой `cancelled`
 * за 27 секунд, а сборка прожила ещё две минуты и умерла сама, доспав свой
 * `sleep 240`. Хелпер, вызванный на сервере руками, объяснил всё:
 *
 *     fd-run-build: build-kill fd-fd-test-node-pg: found=2 killed=0 skipped_unit=2
 *
 * cgroup обоих процессов сборки был `0::/system.slice/frostdeploy.service` —
 * то есть cgroup САМОЙ ПАНЕЛИ. Фильтр «всё, что под system.slice, — это
 * рантайм-юнит сайта» верен ровно для одного случая: когда панель ходит на
 * ЧУЖОЙ хост по SSH и sshd заводит сборке session-scope. На хосте, где панель
 * и проект живут вместе (локальный executor — штатная топология FrostDeploy и
 * ровно та, что на стенде), сборка наследует cgroup панели, попадает под
 * `system.slice` и защищается вместе с рантаймом.
 *
 * Дискриминатор теперь — НЕ слайс, а конкретный юнит:
 *   * cgroup ХЕЛПЕРА (`/proc/self/cgroup`) — это и есть дерево, из которого
 *     сборку запустили: юнит панели при локальном деплое, session-scope при
 *     удалённом. Всё, что сидит в нём же (или в его подгруппе), — сборка.
 *   * любой ДРУГОЙ `*.service` — чужой systemd-юнит: рантайм сайта, соседний
 *     демон. Не трогаем никогда (это и есть гарантия F1).
 *   * `fd-*.service` не трогаем НИКОГДА, даже если он почему-то совпал с нашим
 *     собственным cgroup: юнит проекта называется именно так
 *     (`deriveServiceName`, `server/src/services/service-service.ts`).
 *   * собственный cgroup не прочитался — возвращаемся к прежнему, заведомо
 *     безопасному правилу «весь system.slice защищён»: хуже (сборку не убьём),
 *     но не опаснее.
 */
describe('fd-run-build --build-kill × cgroup панели (QA F-3)', () => {
  const PANEL = '0::/system.slice/frostdeploy.service\n';

  it('убивает сборку, сидящую в cgroup самой панели, и НЕ трогает юнит проекта', () => {
    // Ровно стенд из QA F-3: панель и проект на одном хосте.
    fakeSelfProc(PANEL);
    fakeProc(111, PANEL); // сборка: наследовала cgroup панели через local executor
    fakeProc(222, '0::/system.slice/fd-someproj.service\n'); // ЖИВОЙ САЙТ

    const r = run(['--build-kill', 'fd-someproj'], { pids: [111, 222] });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('found=2 killed=1 skipped_unit=1');
    expect(signalledPids()).toContain('111');
    expect(signalledPids()).not.toContain('222');
  });

  it('убивает и подгруппу собственного cgroup (Delegate=yes у юнита панели)', () => {
    fakeSelfProc(PANEL);
    fakeProc(111, '0::/system.slice/frostdeploy.service/build-42\n');

    const r = run(['--build-kill', 'fd-someproj'], { pids: [111] });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('found=1 killed=1 skipped_unit=0');
    expect(signalledPids()).toContain('111');
  });

  it('не трогает соседний системный юнит, даже когда собственный cgroup известен', () => {
    fakeSelfProc(PANEL);
    fakeProc(333, '0::/system.slice/some-other.service\n');

    const r = run(['--build-kill', 'fd-someproj'], { pids: [333] });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('found=1 killed=0 skipped_unit=1');
    expect(signalledPids()).toEqual([]);
  });

  it('НИКОГДА не трогает fd-*.service — даже если это наш собственный cgroup', () => {
    // Патология: хелпер каким-то образом запущен из cgroup юнита проекта.
    // Гарантия F1 (живой сайт не умирает от отмены сборки) должна пережить и
    // это — она не должна зависеть от одного-единственного признака.
    fakeSelfProc('0::/system.slice/fd-someproj.service\n');
    fakeProc(111, '0::/system.slice/fd-someproj.service\n');

    const r = run(['--build-kill', 'fd-someproj'], { pids: [111] });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('found=1 killed=0 skipped_unit=1');
    expect(signalledPids()).toEqual([]);
  });

  it('без читаемого /proc/self/cgroup откатывается к прежнему правилу «весь system.slice защищён»', () => {
    // fakeSelfProc НЕ вызван — файла нет вовсе.
    fakeProc(111, PANEL);

    const r = run(['--build-kill', 'fd-someproj'], { pids: [111] });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('found=1 killed=0 skipped_unit=1');
    expect(signalledPids()).toEqual([]);
  });

  it('удалённый деплой: чужой session-scope убивается, юнит проекта — нет', () => {
    // Хелпер приехал по SSH и получил СВОЙ session-scope, отличный от того, в
    // котором шла сборка. Поведение до F-3 сохраняется дословно.
    fakeSelfProc('0::/user.slice/user-1000.slice/session-9.scope\n');
    fakeProc(111, '0::/user.slice/user-1000.slice/session-3.scope\n');
    fakeProc(222, '0::/system.slice/fd-someproj.service\n');

    const r = run(['--build-kill', 'fd-someproj'], { pids: [111, 222] });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('found=2 killed=1 skipped_unit=1');
    expect(signalledPids()).toContain('111');
    expect(signalledPids()).not.toContain('222');
  });

  it('понимает cgroup v1 (несколько строк, путь в третьем поле)', () => {
    fakeSelfProc(
      '12:pids:/system.slice/frostdeploy.service\n1:name=systemd:/system.slice/frostdeploy.service\n',
    );
    fakeProc(
      111,
      '12:pids:/system.slice/frostdeploy.service\n1:name=systemd:/system.slice/frostdeploy.service\n',
    );
    fakeProc(
      222,
      '12:pids:/system.slice/fd-someproj.service\n1:name=systemd:/system.slice/fd-someproj.service\n',
    );

    const r = run(['--build-kill', 'fd-someproj'], { pids: [111, 222] });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('found=2 killed=1 skipped_unit=1');
    expect(signalledPids()).toContain('111');
    expect(signalledPids()).not.toContain('222');
  });

  it('на гибридном хосте (v2-строка «/») берёт путь из v1-строки', () => {
    fakeSelfProc('1:name=systemd:/system.slice/frostdeploy.service\n0::/\n');
    fakeProc(111, '1:name=systemd:/system.slice/frostdeploy.service\n0::/\n');

    const r = run(['--build-kill', 'fd-someproj'], { pids: [111] });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('found=1 killed=1 skipped_unit=0');
    expect(signalledPids()).toContain('111');
  });
});
