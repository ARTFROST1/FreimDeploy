import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  buildIsolationAvailable,
  buildIsolationNeeded,
  takeBuildOwnership,
  releaseBuildOwnership,
  runAsBuildUser,
  encodeBuildEnvFrame,
} from '../build-user.js';
import type { Executor } from '../../lib/executor/types.js';

/**
 * Running the build as the project's own unprivileged user.
 *
 * The exposure this closes, measured on the live host BEFORE the change — a
 * build (i.e. any dependency of any deployed project) could read
 * /opt/frostdeploy/.env (ENCRYPTION_KEY), the panel database, the portal env,
 * and reach the Caddy admin socket. No escalation needed: the build simply ran
 * as the panel.
 */

function fakeExecutor() {
  const calls: Array<{ cmd: string; args: string[]; stdin?: string }> = [];
  const executor = {
    target: 'test',
    exec: vi.fn(async (cmd: string, args: string[], opts?: { stdin?: string }) => {
      calls.push({ cmd, args, stdin: opts?.stdin });
      return { stdout: '', stderr: '', exitCode: 0 };
    }),
    execShell: vi.fn(),
    writeFile: vi.fn(),
    readFile: vi.fn(),
    fileExists: vi.fn(),
  } as unknown as Executor;
  return { executor, calls };
}

beforeEach(() => {
  delete process.env.FD_BUILD_HELPER;
  delete process.env.FD_USER_HELPER;
});
afterEach(() => {
  delete process.env.FD_BUILD_HELPER;
  delete process.env.FD_USER_HELPER;
});

describe('buildIsolationAvailable', () => {
  it('probes the TARGET for the helper rather than assuming', async () => {
    // A fleet updates one host at a time. A host whose harden-host.sh predates
    // fd-run-build must keep deploying, so the check has to happen there.
    const { executor, calls } = fakeExecutor();
    await buildIsolationAvailable(executor);

    expect(calls[0]!.cmd).toBe('test');
    expect(calls[0]!.args).toEqual(['-x', '/usr/local/lib/frostdeploy/fd-run-build']);
  });

  it('reports false when the helper is missing', async () => {
    const executor = {
      target: 'test',
      exec: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 1 })),
    } as unknown as Executor;

    expect(await buildIsolationAvailable(executor)).toBe(false);
  });
});

describe('runAsBuildUser', () => {
  it('passes the build script over stdin, never in argv', async () => {
    // argv is visible in `ps` to every account on the host — the same reasoning
    // that moved the GitHub PAT off the git command line.
    const { executor, calls } = fakeExecutor();
    await runAsBuildUser(executor, 'fd-shop', 'npm run build', { cwd: '/srv/frostdeploy/shop' });

    expect(calls[0]!.stdin).toBe(`${encodeBuildEnvFrame({})}npm run build`);
    expect(calls[0]!.args.join(' ')).not.toContain('npm run build');
  });

  it('invokes the root helper with the user and cwd', async () => {
    const { executor, calls } = fakeExecutor();
    await runAsBuildUser(executor, 'fd-shop', 'x', { cwd: '/srv/frostdeploy/shop' });

    expect(calls[0]!.cmd).toBe('sudo');
    expect(calls[0]!.args).toEqual([
      '/usr/local/lib/frostdeploy/fd-run-build',
      '--env-stdin',
      'fd-shop',
      '/srv/frostdeploy/shop',
    ]);
  });

  // ─── QA F-2: значения env не имеют права попадать в argv ──────────────────
  //
  // Живой прогон 2026-08-28: переменная проекта, помеченная «в сборку», со
  // значением `qa-leak-canary-8842` уехала СЫРЬЁМ в journald —
  //   sudo[117890]: frostdeploy : (command continued) … QA_LEAK_TOKEN=qa-leak-canary-8842
  // Маскирование панели тут ни при чём и работает: в `deployment_logs` стоит
  // `***`. В журнал пишет САМ sudo, свою argv, и это хуже, чем задокументированный
  // риск «видно в ps»: журнал лежит на диске, переживает перезагрузку и уезжает
  // в экспорты и бэкапы.
  it('никогда не кладёт значения env в argv — они едут кадром на stdin', async () => {
    const { executor, calls } = fakeExecutor();
    await runAsBuildUser(executor, 'fd-shop', 'x', {
      cwd: '/srv/frostdeploy/shop',
      env: { CI: 'true', QA_LEAK_TOKEN: 'qa-leak-canary-8842' },
    });

    expect(calls[0]!.args.join(' ')).not.toContain('qa-leak-canary-8842');
    expect(calls[0]!.args.join(' ')).not.toContain('QA_LEAK_TOKEN');
    expect(calls[0]!.args).toEqual([
      '/usr/local/lib/frostdeploy/fd-run-build',
      '--env-stdin',
      'fd-shop',
      '/srv/frostdeploy/shop',
    ]);
    expect(calls[0]!.stdin).toBe('FD-ENV-V1 2\nCI=true\0QA_LEAK_TOKEN=qa-leak-canary-8842\0x');
  });

  it('кадр переживает значения с переносами строк, «=» и не-ASCII', async () => {
    // Значение переменной — произвольный текст владельца (PEM, JSON, русский).
    // Раньше оно ехало одним элементом argv и доезжало байт в байт; кадр обязан
    // делать то же самое, иначе «починили утечку, сломали сборки».
    const env = {
      PEM: '-----BEGIN KEY-----\nline2\n-----END KEY-----\n',
      EQ: 'a=b=c',
      RU: 'привет мир',
    };
    const { executor, calls } = fakeExecutor();
    await runAsBuildUser(executor, 'fd-shop', 'build', { cwd: '/srv/frostdeploy/shop', env });

    const stdin = calls[0]!.stdin!;
    expect(stdin.startsWith('FD-ENV-V1 3\n')).toBe(true);
    const payload = stdin.slice('FD-ENV-V1 3\n'.length);
    const parts = payload.split('\0');
    expect(parts.slice(0, 3)).toEqual([`PEM=${env.PEM}`, `EQ=${env.EQ}`, `RU=${env.RU}`]);
    expect(parts[3]).toBe('build'); // хвост кадра — сам скрипт
  });

  it('отказывает в NUL внутри значения — он же разделитель кадра', () => {
    expect(() => encodeBuildEnvFrame({ X: 'a\0b' })).toThrow(/NUL/);
  });

  it('отказывает в имени переменной, которое отверг бы и хелпер', () => {
    expect(() => encodeBuildEnvFrame({ 'BAD-NAME': 'v' })).toThrow(/BAD-NAME/);
    expect(() => encodeBuildEnvFrame({ '1ST': 'v' })).toThrow(/1ST/);
  });

  // ─── Разъезд версий: панель новая, хелпер на клиентском сервере старый ────
  //
  // Парк обновляется по одному хосту, ровно та же причина, по которой вообще
  // существует buildIsolationAvailable. Старый хелпер видит `--env-stdin` на
  // месте имени пользователя и падает на своей же валидации ДО любого
  // действия (`refusing build user '--env-stdin'`) — то есть повтор безопасен,
  // ничего не выполнилось и выполниться не могло.
  it('падение старого хелпера на --env-stdin ⇒ повтор старым контрактом + громкий лог', async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const executor = {
      target: 'test',
      exec: vi.fn(async (_cmd: string, args: string[], opts?: { stdin?: string }) => {
        calls.push({ args, stdin: opts?.stdin });
        if (args.includes('--env-stdin')) {
          return {
            stdout: '',
            stderr: "fd-run-build: refusing build user '--env-stdin' (expected ^fd-[a-z0-9-]+$)",
            exitCode: 1,
          };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      }),
    } as unknown as Executor;
    const logs: string[] = [];

    await runAsBuildUser(executor, 'fd-shop', 'build', {
      cwd: '/srv/frostdeploy/shop',
      env: { CI: 'true' },
      onLog: (l) => logs.push(l),
    });

    expect(calls).toHaveLength(2);
    expect(calls[1]!.args).toEqual([
      '/usr/local/lib/frostdeploy/fd-run-build',
      'fd-shop',
      '/srv/frostdeploy/shop',
      'CI=true',
    ]);
    expect(calls[1]!.stdin).toBe('build'); // старый контракт: stdin — только скрипт
    expect(logs.join('\n')).toMatch(/harden-host\.sh/);
  });

  // ROADMAP §6.21: выпилить legacy-ветку можно будет ровно тогда, когда в
  // логах парка перестанет появляться это предупреждение. Значит оно обязано
  // появляться на КАЖДОМ откате к старому контракту, а не только там, где
  // есть что утечь. Иначе проект без переменных сборки на необновлённом хосте
  // молча уходит в старую ветку, и «в логах чисто» перестаёт что-либо значить.
  it('откат к старому контракту виден в логе и БЕЗ переменных сборки (§6.21)', async () => {
    const calls: Array<{ args: string[] }> = [];
    const executor = {
      target: 'test',
      exec: vi.fn(async (_cmd: string, args: string[]) => {
        calls.push({ args });
        if (args.includes('--env-stdin')) {
          return {
            stdout: '',
            stderr: "fd-run-build: refusing build user '--env-stdin' (expected ^fd-[a-z0-9-]+$)",
            exitCode: 1,
          };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      }),
    } as unknown as Executor;
    const logs: string[] = [];

    await runAsBuildUser(executor, 'fd-shop', 'build', {
      cwd: '/srv/frostdeploy/shop',
      onLog: (l) => logs.push(l),
    });

    expect(calls).toHaveLength(2);
    // Стабильный маркер, по которому владелец грепает логи парка перед выпилом.
    expect(logs.join('\n')).toMatch(/fd-run-build на этом хосте старше панели/);
    expect(logs.join('\n')).toMatch(/harden-host\.sh/);
  });

  it('упавшая сборка, ПЕЧАТАЮЩАЯ --env-stdin, не считается старым хелпером', async () => {
    // Вывод сюда приходит вместе со stdout самой сборки, а он произвольный:
    // проект вполне может напечатать этот флаг (скажем, собирается сам
    // FrostDeploy). Признак разъезда версий — целое сообщение USER_RE-отказа
    // старого хелпера, а не отдельный токен; иначе такой лог вызвал бы
    // повторный прогон уже выполненной работы.
    const executor = {
      target: 'test',
      exec: vi.fn(async () => ({
        stdout: 'docs: смотри флаг --env-stdin в scripts/fd-run-build\n',
        stderr: 'npm ERR! build failed',
        exitCode: 1,
      })),
    } as unknown as Executor;

    await expect(
      runAsBuildUser(executor, 'fd-shop', 'x', {
        cwd: '/srv/frostdeploy/shop',
        env: { CI: 'true' },
      }),
    ).rejects.toThrow(/Build step failed/);
    expect(executor.exec).toHaveBeenCalledTimes(1);
  });

  it('обычный отказ сборки НЕ повторяется вторым запуском', async () => {
    // Повтор допустим ровно потому, что старый хелпер падает до любого
    // действия. Настоящий отказ сборки — уже выполненная работа; повторить её
    // значит собрать дважды.
    const executor = {
      target: 'test',
      exec: vi.fn(async () => ({ stdout: '', stderr: 'npm ERR! build failed', exitCode: 1 })),
    } as unknown as Executor;

    await expect(
      runAsBuildUser(executor, 'fd-shop', 'x', { cwd: '/srv/frostdeploy/shop' }),
    ).rejects.toThrow(/exit 1/);
    expect(executor.exec).toHaveBeenCalledTimes(1);
  });

  it('rejects a username that is not a project user', async () => {
    // Defence in depth: the helper validates too, but a bad name must never even
    // be handed to sudo.
    const { executor } = fakeExecutor();
    await expect(runAsBuildUser(executor, 'root', 'x', { cwd: '/srv' })).rejects.toThrow(
      /Refusing "root" as a build user/,
    );
  });

  it('turns a non-zero exit into a thrown error so the deploy fails', async () => {
    const executor = {
      target: 'test',
      exec: vi.fn(async () => ({ stdout: '', stderr: 'boom', exitCode: 2 })),
    } as unknown as Executor;

    await expect(runAsBuildUser(executor, 'fd-shop', 'x', { cwd: '/srv' })).rejects.toThrow(
      /exit 2.*boom/s,
    );
  });
});

describe('ownership handoff', () => {
  it('hands the release dir to the build user, then back', async () => {
    // Group access is not enough: a build creates files and directories, so it
    // has to own the tree while it runs.
    const { executor, calls } = fakeExecutor();
    await takeBuildOwnership(executor, 'fd-shop', '/srv/frostdeploy/shop/releases/x');
    await releaseBuildOwnership(executor, 'fd-shop', '/srv/frostdeploy/shop/releases/x');

    expect(calls[0]!.args).toEqual([
      '/usr/local/lib/frostdeploy/fd-create-user',
      '--build-own',
      'fd-shop',
      '/srv/frostdeploy/shop/releases/x',
    ]);
    expect(calls[1]!.args[1]).toBe('--build-reclaim');
  });

  it('refuses to hand ownership to a non-project account', async () => {
    const { executor } = fakeExecutor();
    await expect(takeBuildOwnership(executor, 'root', '/srv/x')).rejects.toThrow(
      /Refusing "root" as a build user/,
    );
    // `frostdeploy` is a valid unix name too — and it is precisely the account
    // whose privileges we are trying to get away from.
    await expect(takeBuildOwnership(executor, 'frostdeploy', '/srv/x')).rejects.toThrow(
      /Refusing "frostdeploy" as a build user/,
    );
  });
});

describe('buildIsolationNeeded', () => {
  const svc = (buildCommand: string | null, install: string) => ({ buildCommand, install });

  it('is false for a deploy that runs no code at all', () => {
    // The plain-HTML case: nothing to isolate, so no account and no chown -R.
    expect(buildIsolationNeeded([svc(null, 'none')])).toBe(false);
  });

  it('is true as soon as one service builds', () => {
    expect(buildIsolationNeeded([svc(null, 'none'), svc('npm run build', 'none')])).toBe(true);
  });

  it('is true for install:auto, because only the target knows if a lockfile is there', () => {
    // Conservative on purpose: "no build command" does not mean "no code runs" —
    // a package manager's lifecycle scripts are exactly what isolation contains.
    expect(buildIsolationNeeded([svc(null, 'auto')])).toBe(true);
  });

  it('is false for an empty service list rather than throwing', () => {
    expect(buildIsolationNeeded([])).toBe(false);
  });
});
