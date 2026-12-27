import { describe, it, expect, vi } from 'vitest';
import {
  renderUnit,
  validateServiceName,
  unitProps,
  unitDetailedProps,
  type UnitSpec,
} from '../systemd-unit.js';
import type { Executor } from '../../lib/executor/index.js';

/** Stub Executor whose exec() returns a fixed systemctl-show-style result. */
function fakeExecutor(result: { exitCode: number; stdout: string; stderr: string }): Executor {
  return {
    target: 'test',
    exec: vi.fn().mockResolvedValue(result),
    execShell: vi.fn(),
    writeFile: vi.fn(),
    readFile: vi.fn(),
    fileExists: vi.fn(),
  } as unknown as Executor;
}

const base: UnitSpec = {
  serviceName: 'fd-site',
  workingDir: '/srv/frostdeploy/site/current',
  startCmd: 'node server.mjs',
  port: 4321,
  envFilePath: '/srv/frostdeploy/site/shared/.env',
  runUser: 'fd-site',
  expectedRunUser: 'fd-site',
  writablePaths: ['/srv/frostdeploy/site/shared'],
  runtime: 'node',
  role: 'web',
};

/** Fills in the fields every UnitSpec needs; caller supplies runtime/role (and overrides). */
function baseSpec(overrides: Partial<UnitSpec> & Pick<UnitSpec, 'runtime' | 'role'>): UnitSpec {
  return {
    serviceName: 'fd-x-bot',
    workingDir: '/srv/x/current',
    startCmd: 'node bot.mjs',
    envFilePath: '/srv/x/shared/.env',
    runUser: 'fd-x',
    expectedRunUser: 'fd-x',
    writablePaths: ['/srv/x/shared'],
    port: null,
    ...overrides,
  };
}

describe('renderUnit — core', () => {
  it('runs as the given user with the real start command and port', () => {
    const unit = renderUnit(base);
    expect(unit).toContain('User=fd-site');
    expect(unit).toContain("ExecStart=/bin/bash -c 'node server.mjs'");
    expect(unit).toContain('Environment=PORT=4321');
  });
  /**
   * B3 живого деплоя InstaSlider (2026-09-01). `bash -lc` — login shell: он
   * читает `/etc/profile` и `~/.bash_profile`. Под `ProtectHome=yes` домашний
   * каталог сервису недоступен, поэтому КАЖДЫЙ старт юнита писал в журнал
   * `/bin/bash: /home/fd-<проект>/.bash_profile: Permission denied` — строка,
   * которую при разборе инцидента ищут как настоящую проблему. Хуже шума:
   * `/etc/profile` в Debian БЕЗУСЛОВНО перезаписывает `PATH`, то есть съедал
   * `venvBin` и `extraPath`, которые юнит объявляет строкой `Environment=PATH=`.
   */
  it('runs the start command WITHOUT a login shell', () => {
    const unit = renderUnit(base);
    expect(unit).toContain("ExecStart=/bin/bash -c '");
    expect(unit).not.toContain('-lc');
  });
  it('includes the hardening directives', () => {
    const unit = renderUnit(base);
    expect(unit).toContain('NoNewPrivileges=yes');
    expect(unit).toContain('ProtectSystem=strict');
    expect(unit).toContain('ReadWritePaths=/srv/frostdeploy/site/shared');
  });
  it('escapes single quotes in the start command', () => {
    const unit = renderUnit({ ...base, startCmd: "node -e 'x'" });
    expect(unit).toContain("node -e '\\''x'\\''");
  });
  it('rejects a start command with a newline', () => {
    expect(() => renderUnit({ ...base, startCmd: 'a\nb' })).toThrow(/single line/);
  });
  it('rejects another non-root service account', () => {
    expect(() => renderUnit({ ...base, runUser: 'postgres' })).toThrow(/must run as fd-site/);
  });
});

describe('renderUnit — resource limits (§13.4)', () => {
  it('omits limit directives when unset', () => {
    const unit = renderUnit(base);
    expect(unit).not.toContain('MemoryMax');
    expect(unit).not.toContain('CPUQuota');
    expect(unit).not.toContain('LimitNOFILE');
  });
  it('emits MemoryMax / CPUQuota / LimitNOFILE when set', () => {
    const unit = renderUnit({ ...base, memMax: '512M', cpuQuota: '50%', limitNofile: 65536 });
    expect(unit).toContain('MemoryMax=512M');
    expect(unit).toContain('CPUQuota=50%');
    expect(unit).toContain('LimitNOFILE=65536');
  });
  it('accepts a bare byte count for memMax', () => {
    expect(renderUnit({ ...base, memMax: '536870912' })).toContain('MemoryMax=536870912');
  });
  it.each(['512MB', 'abc', '10%', '5.5G'])('rejects invalid memMax %s', (m) => {
    expect(() => renderUnit({ ...base, memMax: m })).toThrow(/Invalid memMax/);
  });
  it.each(['50', '50pct', 'half'])('rejects invalid cpuQuota %s', (c) => {
    expect(() => renderUnit({ ...base, cpuQuota: c })).toThrow(/Invalid cpuQuota/);
  });
});

describe('renderUnit — runtime/role-aware environment', () => {
  it('node-web unit has PORT and NODE_ENV', () => {
    const u = renderUnit(baseSpec({ runtime: 'node', role: 'web', port: 4010 }));
    expect(u).toContain('Environment=PORT=4010');
    expect(u).toContain('Environment=NODE_ENV=production');
  });

  // Bind contract: health checks and Caddy both dial 127.0.0.1:<port>, so the
  // unit must pin the bind address too — frameworks that default to the name
  // "localhost" (Astro/Nitro/SvelteKit) may resolve it to ::1 only and then a
  // perfectly healthy app fails every IPv4 probe (Les-Mubles, 2026-08-12).
  it('port-bearing unit pins HOST to 127.0.0.1', () => {
    const u = renderUnit(baseSpec({ runtime: 'node', role: 'web', port: 4010 }));
    expect(u).toContain('Environment=HOST=127.0.0.1');
  });

  it('python-worker unit has no PORT, has PYTHONUNBUFFERED, venv on PATH', () => {
    const u = renderUnit(
      baseSpec({
        runtime: 'python',
        role: 'worker',
        port: null,
        venvBin: '/srv/x/current/bot/.venv/bin',
      }),
    );
    expect(u).not.toContain('Environment=PORT=');
    expect(u).not.toContain('NODE_ENV');
    expect(u).toContain('Environment=PYTHONUNBUFFERED=1');
    expect(u).toContain('/srv/x/current/bot/.venv/bin'); // в PATH
  });

  it('node-worker unit omits PORT but keeps NODE_ENV', () => {
    const u = renderUnit(baseSpec({ runtime: 'node', role: 'worker', port: null }));
    expect(u).not.toContain('Environment=PORT=');
    expect(u).not.toContain('Environment=HOST=');
    expect(u).toContain('NODE_ENV=production');
  });
});

/**
 * DEP-F6, живой прогон 2026-09-03: `systemctl kill` (SIGTERM) на python-воркере
 * завершил его КОДОМ 0, `Restart=on-failure` отказом это не счёл, и юнит остался
 * мёртвым навсегда при `NRestarts=0` — молча, с успешным последним деплоем.
 */
describe('renderUnit — политика перезапуска зависит от роли (DEP-F6)', () => {
  it('воркер поднимается после ЛЮБОГО выхода, включая нулевой', () => {
    const u = renderUnit(baseSpec({ runtime: 'python', role: 'worker', port: null }));
    expect(u).toContain('Restart=always');
    expect(u).not.toContain('Restart=on-failure');
  });

  it('веб-сервис остаётся на on-failure — чистый выход там штатен', () => {
    // Иначе `stopUnit` (teardown, откат) воевал бы с systemd за один и тот же
    // юнит: панель гасит, systemd поднимает.
    const u = renderUnit(baseSpec({ runtime: 'node', role: 'web', port: 4010 }));
    expect(u).toContain('Restart=on-failure');
    expect(u).not.toContain('Restart=always');
  });

  it('директива ровно одна, какой бы ни была роль', () => {
    for (const role of ['web', 'worker'] as const) {
      const u = renderUnit(baseSpec({ runtime: 'node', role, port: role === 'web' ? 4010 : null }));
      expect(u.split('\n').filter((l) => l.startsWith('Restart=')).length).toBe(1);
    }
  });
});

describe('unitProps', () => {
  // Property lines deliberately mimic live systemd 252, which prints NRestarts
  // BEFORE ActiveState/SubState regardless of the -p request order — the exact
  // trap that made positional --value parsing misread a healthy worker as
  // state="268" and roll back a successful deploy (Les-Mubles, 2026-08-12).
  it('parses key=value systemctl show output regardless of property order', async () => {
    const executor = fakeExecutor({
      exitCode: 0,
      stdout: 'NRestarts=2\nActiveState=active\nSubState=running',
      stderr: '',
    });
    const props = await unitProps(executor, 'fd-x-bot');
    expect(props).toEqual({ activeState: 'active', subState: 'running', nRestarts: 2 });
    expect(executor.exec).toHaveBeenCalledWith(
      'systemctl',
      ['show', 'fd-x-bot', '-p', 'ActiveState,SubState,NRestarts'],
      { allowNonZero: true },
    );
  });

  it('defaults to unknown/unknown/0 on empty stdout (destructuring-defaults fix)', async () => {
    const executor = fakeExecutor({ exitCode: 1, stdout: '', stderr: 'unit not found' });
    const props = await unitProps(executor, 'fd-gone');
    expect(props).toEqual({ activeState: 'unknown', subState: 'unknown', nRestarts: 0 });
  });

  it('falls back to 0 restarts when NRestarts is non-numeric', async () => {
    const executor = fakeExecutor({
      exitCode: 0,
      stdout: 'NRestarts=abc\nActiveState=active\nSubState=running',
      stderr: '',
    });
    const props = await unitProps(executor, 'fd-x-bot');
    expect(props.nRestarts).toBe(0);
  });

  it('rejects an invalid service name before calling the executor', async () => {
    const executor = fakeExecutor({ exitCode: 0, stdout: '', stderr: '' });
    await expect(unitProps(executor, 'Bad Name')).rejects.toThrow(/Invalid service name/);
    expect(executor.exec).not.toHaveBeenCalled();
  });
});

describe('unitDetailedProps', () => {
  it('parses all five properties from key=value systemctl show output', async () => {
    const executor = fakeExecutor({
      exitCode: 0,
      stdout:
        'NRestarts=2\nMemoryCurrent=41943040\nActiveState=active\nSubState=running\nActiveEnterTimestamp=Thu 2024-01-01 10:00:00 UTC',
      stderr: '',
    });
    const props = await unitDetailedProps(executor, 'fd-x-bot');
    expect(props).toEqual({
      activeState: 'active',
      subState: 'running',
      nRestarts: 2,
      memoryBytes: 41943040,
      activeSince: 'Thu 2024-01-01 10:00:00 UTC',
    });
    expect(executor.exec).toHaveBeenCalledWith(
      'systemctl',
      [
        'show',
        'fd-x-bot',
        '-p',
        'ActiveState,SubState,NRestarts,MemoryCurrent,ActiveEnterTimestamp',
      ],
      { allowNonZero: true, timeout: 8_000 },
    );
  });

  it('parses MemoryCurrent="[not set]" as null', async () => {
    const executor = fakeExecutor({
      exitCode: 0,
      stdout:
        'NRestarts=0\nMemoryCurrent=[not set]\nActiveState=active\nSubState=running\nActiveEnterTimestamp=',
      stderr: '',
    });
    const props = await unitDetailedProps(executor, 'fd-x-bot');
    expect(props.memoryBytes).toBeNull();
    expect(props.activeSince).toBeNull();
  });

  it('parses the cgroup v1 u64-max MemoryCurrent sentinel as null', async () => {
    const executor = fakeExecutor({
      exitCode: 0,
      stdout:
        'NRestarts=0\nMemoryCurrent=18446744073709551615\nActiveState=active\nSubState=running\nActiveEnterTimestamp=Thu 2024-01-01 10:00:00 UTC',
      stderr: '',
    });
    const props = await unitDetailedProps(executor, 'fd-x-bot');
    expect(props.memoryBytes).toBeNull();
  });

  it('defaults to unknown/unknown/0/null/null on empty stdout', async () => {
    const executor = fakeExecutor({ exitCode: 1, stdout: '', stderr: 'unit not found' });
    const props = await unitDetailedProps(executor, 'fd-gone');
    expect(props).toEqual({
      activeState: 'unknown',
      subState: 'unknown',
      nRestarts: 0,
      memoryBytes: null,
      activeSince: null,
    });
  });

  it('rejects an invalid service name before calling the executor', async () => {
    const executor = fakeExecutor({ exitCode: 0, stdout: '', stderr: '' });
    await expect(unitDetailedProps(executor, 'Bad Name')).rejects.toThrow(/Invalid service name/);
    expect(executor.exec).not.toHaveBeenCalled();
  });
});

describe('validateServiceName', () => {
  it.each(['fd-site', 'fd-my-app1'])('accepts %s', (n) => {
    expect(() => validateServiceName(n)).not.toThrow();
  });
  it.each(['Bad', '-x', 'a b', 'a;b'])('rejects %s', (n) => {
    expect(() => validateServiceName(n)).toThrow(/Invalid service name/);
  });
});

/**
 * The sandbox.
 *
 * These assertions exist mostly to stop three specific directives from being
 * added "for completeness". Each looks like an obvious win and each breaks real
 * applications — MemoryDenyWriteExecute kills V8's JIT outright, so every Node app
 * on the platform would fail to start. All three were verified against a live host
 * before being excluded; see SANDBOX_DIRECTIVES for the measurements.
 */
describe('renderUnit — systemd sandbox', () => {
  const spec = {
    serviceName: 'fd-sandbox',
    runUser: 'fd-sandbox',
    expectedRunUser: 'fd-sandbox',
    workingDir: '/srv/frostdeploy/sandbox/current',
    startCmd: 'node server.js',
    envFilePath: '/srv/frostdeploy/sandbox/shared/.env',
    writablePaths: ['/srv/frostdeploy/sandbox'],
    runtime: 'node' as const,
    port: 4322,
  };

  it('applies the confinement directives', () => {
    const unit = renderUnit(spec as never);
    for (const directive of [
      'NoNewPrivileges=yes',
      'ProtectSystem=strict',
      'ProtectHome=yes',
      'PrivateTmp=yes',
      'PrivateDevices=yes',
      'ProtectKernelTunables=yes',
      'ProtectKernelModules=yes',
      'ProtectKernelLogs=yes',
      'ProtectControlGroups=yes',
      'ProtectClock=yes',
      'ProtectHostname=yes',
      'RestrictSUIDSGID=yes',
      'RestrictRealtime=yes',
      'LockPersonality=yes',
      'SystemCallArchitectures=native',
      'SystemCallFilter=@system-service',
      'RemoveIPC=yes',
    ]) {
      expect(unit).toContain(directive);
    }
  });

  it('sets UMask=0027 so app-created files are not world-readable', () => {
    // Every site shares the filesystem, so one project's dropped .env would
    // otherwise be readable by the next.
    expect(renderUnit(spec as never)).toContain('UMask=0027');
  });

  it('never emits MemoryDenyWriteExecute — it would break V8 JIT', () => {
    expect(renderUnit(spec as never)).not.toContain('MemoryDenyWriteExecute');
  });

  it('never emits RestrictNamespaces — it would break Chromium/Puppeteer', () => {
    expect(renderUnit(spec as never)).not.toContain('RestrictNamespaces');
  });

  it('never emits RestrictAddressFamilies — os.networkInterfaces() needs netlink', () => {
    expect(renderUnit(spec as never)).not.toContain('RestrictAddressFamilies');
  });

  it('never emits CapabilityBoundingSet — fd-install-unit rejects the directive', () => {
    // A unit could otherwise use it to WIDEN the set, so the helper refuses it
    // outright; emitting one here would make every deploy fail validation.
    expect(renderUnit(spec as never)).not.toContain('CapabilityBoundingSet');
  });

  it('keeps the project tree writable', () => {
    expect(renderUnit(spec as never)).toContain('ReadWritePaths=/srv/frostdeploy/sandbox');
  });
});

/**
 * Порядок старта и слайсы: закреплено СЕГОДНЯШНЕЕ решение, а не желаемое.
 *
 * Разбор — в самом `renderUnit`, перед шаблоном юнита (спека мультисервиса
 * R2 §14 и ROADMAP §6.2). Коротко: объявить зависимость между сервисами
 * негде — `serviceEntrySchema` в `@fd/shared` строгая и поля `dependsOn` не
 * несёт, колонки в `services` тоже нет; а слайс на клиента упирается в то,
 * что модели клиента фактически нет (`projects.client_id` всегда `null`).
 *
 * Смысл этих проверок — не «ничего не менять», а «менять осознанно»:
 * директивы, которые ПЕРЕНОСЯТ ОТКАЗ с одного юнита на другой, не должны
 * появиться мимоходом, вместе с безобидным `After=`.
 */
describe('renderUnit — порядок старта и cgroup-слайсы (R2 §14, §6.2)', () => {
  const spec = baseSpec({ runtime: 'node', role: 'web', port: 4322 });

  it.each(['Requires=', 'BindsTo=', 'PartOf=', 'Requisite='])(
    'никогда не эмитит %s — эта директива роняет зависимый юнит вместе с ведущим',
    (directive) => {
      // Для «сайт + бот», ради которых R2 и написан, это строго хуже
      // параллельного старта: отказ одного сервиса становится отказом
      // проекта целиком. Порядок задаётся `After=` (при желании плюс
      // мягкий `Wants=`), и только им.
      expect(renderUnit(spec as never)).not.toContain(directive);
    },
  );

  it('единственная директива упорядочивания — After=network.target', () => {
    // Появление второй строки `After=` — это ввод зависимости между
    // сервисами, и она обязана быть видна в диффе, а не приехать молча
    // вместе с чем-то ещё.
    const after = renderUnit(spec as never).match(/^After=.*$/gm) ?? [];
    expect(after).toEqual(['After=network.target']);
  });

  it('Slice= не ставится: лимиты сегодня per-service, а не per-клиент', () => {
    // Появился `Slice=` — значит кто-то ответил на вопрос «что такое клиент».
    // Тогда и разбор перед шаблоном юнита пора переписать.
    expect(renderUnit(spec as never)).not.toContain('Slice=');
  });

  it('MemoryMax/CPUQuota остаются на ЮНИТЕ — проект из N сервисов получает бюджет N раз', () => {
    // Не дефект рендера, а следствие отсутствия слайса; зафиксировано, чтобы
    // «почему бюджет утроился» не пришлось выяснять на живом хосте заново.
    const unit = renderUnit({ ...spec, memMax: '512M', cpuQuota: '50%' } as never);
    expect(unit).toContain('MemoryMax=512M');
    expect(unit).toContain('CPUQuota=50%');
    expect(unit).not.toContain('Slice=');
  });
});
