import { UNIX_USER_RE, isForbiddenRunUser } from '@fd/shared';
import type { Executor } from '../lib/executor/index.js';

const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
// NOTE: the unit directory is no longer decided here. `fd-install-unit`
// hardcodes /etc/systemd/system on purpose — a root helper must never take its
// target path from the environment of the caller it is protecting against.
// FD_UNIT_DIR still exists for the e2e stubs, which honour it themselves.

export interface UnitSpec {
  /** Fully qualified service name, e.g. "fd-my-site" */
  serviceName: string;
  /** WorkingDirectory — the `current` symlink of the project */
  workingDir: string;
  /** Real start command from config/DB — v1 hardcoded `npm start` */
  startCmd: string;
  /** null for services with no listening port (workers) */
  port: number | null;
  envFilePath: string;
  /** Unix user the app runs as (never root) */
  runUser: string;
  /** Dedicated project identity derived by the pipeline, never from API input. */
  expectedRunUser: string;
  /** Paths the service may write to (shared dir) */
  writablePaths: string[];
  /** Process runtime — drives NODE_ENV/PYTHONUNBUFFERED */
  runtime: 'node' | 'python';
  /**
   * web services get PORT (when set); workers typically don't.
   * Заведено под worker-healthcheck (задача 1.4); с DEP-F6 `renderUnit` читает
   * его и сам — от роли зависит `Restart=` (см. `restartPolicy`).
   */
  role: 'web' | 'worker';
  /** Prepended to PATH so the venv's python/pip resolve first */
  venvBin?: string;
  extraPath?: string;
  limitNofile?: number;
  /** systemd MemoryMax, e.g. "512M" (resource limits, §13.4) */
  memMax?: string;
  /** systemd CPUQuota, e.g. "50%" */
  cpuQuota?: string;
}

const MEM_MAX_RE = /^\d+[KMGT]?$/;
const CPU_QUOTA_RE = /^\d+%$/;

/**
 * Политика перезапуска — РАЗНАЯ для веб-сервиса и воркера (DEP-F6).
 *
 * До живого прогона 2026-09-03 здесь стояло `Restart=on-failure` на всё
 * подряд — единственная строка юнита без объяснения, чем она оплачена.
 * `systemctl kill` (SIGTERM) на python-воркере показал цену: процесс завершился
 * ЧИСТО, кодом 0, systemd отказом это не счёл, и юнит остался мёртвым навсегда
 * с `NRestarts=0`.
 *
 * Для ВЕБ-сервиса `on-failure` верен: чистый выход там — это штатная остановка
 * (в том числе наша собственная, `stopUnit` в teardown и на откате), и
 * поднимать сервис против воли панели нельзя.
 *
 * Для ВОРКЕРА такого сценария нет вовсе. У `role: worker` нет ни порта, ни
 * маршрута, ни посетителя, который заметит пропажу: сайт отдал бы 502, а бот
 * просто перестаёт отвечать — молча, при успешном последнем деплое и статусе
 * `active` в панели (эта колонка означает «деплой прошёл», а не «процесс
 * жив»). Любой выход воркера — аномалия, включая выход нулём: закончившийся
 * главный цикл, проглоченное исключение, случайный `sys.exit()`.
 *
 * `always` НЕ мешает управлять юнитом руками: `systemctl stop` и `stopUnit`
 * гасят его штатно и перезапуска не вызывают — это `stop`, а не «процесс
 * умер». Разгон на цикле ограничен встроенным `StartLimitBurst` systemd
 * (5 запусков за 10 с), после чего юнит уходит в `failed` — то есть
 * скрипт-однодневка, ошибочно объявленный воркером, станет ВИДНЕЕ, чем
 * сегодняшнее тихое `inactive`.
 */
function restartPolicy(role: UnitSpec['role']): string {
  return role === 'worker' ? 'Restart=always' : 'Restart=on-failure';
}

/**
 * systemd sandbox applied to every deployed app.
 *
 * The threat model is narrow and concrete: `ExecStart` is repository content. A
 * project's own code — or any of its dependencies — runs here, and the platform
 * hosts several unrelated customers on one host. So the unit should be able to
 * serve HTTP out of its own directory and do essentially nothing else.
 *
 * WHAT IS DELIBERATELY ABSENT matters as much as what is present, because each of
 * these looks like an obvious win and breaks real applications:
 *
 *  - MemoryDenyWriteExecute — the classic mistake. V8 needs writable+executable
 *    pages for JIT, so this kills every Node app at startup. Same for any runtime
 *    that JITs, which is most of them.
 *  - RestrictNamespaces — breaks Chromium's sandbox, i.e. anything doing
 *    Puppeteer/Playwright screenshots or PDF generation at runtime.
 *  - RestrictAddressFamilies — looks safe for a web app, but on Linux
 *    `os.networkInterfaces()` reaches the kernel over NETLINK, so denying
 *    AF_NETLINK breaks a routine call with a baffling error.
 *  - CapabilityBoundingSet — would be a no-op here (the unit already runs as an
 *    unprivileged user, which has no capabilities) and fd-install-unit rejects the
 *    directive outright, since a unit could otherwise use it to widen rather than
 *    narrow.
 *  - PrivateUsers / ProtectProc — subtle breakage for little gain on a service
 *    that is already non-root.
 *  - SystemCallFilter=~@privileged — attractive (drops setuid/setgid/chown) but
 *    @privileged includes chown, and an app legitimately chowning inside its own
 *    tree would break. Not worth a customer outage for 0.2 of a score.
 *
 * Measured on the live host with a real Node app under this exact unit: JIT works,
 * `os.networkInterfaces()` works, the app writes inside its own tree, and writing
 * to /etc is refused. `systemd-analyze security` rates it 4.6 (OK) — the remaining
 * findings are almost entirely CapabilityBoundingSet items, which the tool counts
 * without noticing that User= is unprivileged and therefore holds no capabilities.
 *
 * Verify a real unit with `systemd-analyze security fd-<name>` after changing
 * anything here.
 */
const SANDBOX_DIRECTIVES = [
  '# Hardening — see SANDBOX_DIRECTIVES in systemd-unit.ts before adding more',
  'NoNewPrivileges=yes',
  'ProtectSystem=strict',
  'ProtectHome=yes',
  'PrivateTmp=yes',
  // No raw device access: an app serving HTTP has no business with /dev/sda.
  'PrivateDevices=yes',
  'ProtectKernelTunables=yes',
  'ProtectKernelModules=yes',
  'ProtectKernelLogs=yes',
  'ProtectControlGroups=yes',
  'ProtectClock=yes',
  'ProtectHostname=yes',
  // Cannot create setuid/setgid files — removes one route to a persistent foothold.
  'RestrictSUIDSGID=yes',
  'RestrictRealtime=yes',
  'LockPersonality=yes',
  'SystemCallArchitectures=native',
  // @system-service is systemd's own allowlist for ordinary long-running daemons;
  // it leaves out module loading, keyring, mount, reboot, and similar.
  'SystemCallFilter=@system-service',
  // 0027 = rw-r----- on files, rwxr-x--- on dirs. Without it an app's uploads,
  // caches and logs land world-readable, and every site on the host shares the
  // filesystem — so one project's dropped .env is readable by the next.
  // systemd-analyze flags the default explicitly; the panel's own units already
  // set this, deployed apps did not.
  'UMask=0027',
  // Tear down SysV IPC left behind by the per-site user when the service stops.
  'RemoveIPC=yes',
].join('\n');

export function validateServiceName(name: string): void {
  if (!NAME_RE.test(name)) {
    throw new Error(`Invalid service name: "${name}"`);
  }
}

/**
 * Rendered as a template literal — the EJS dependency is gone.
 * Hardening directives follow the plan (§8): the unit cannot escalate,
 * sees a read-only system, and can write only to its shared dir.
 *
 * ExecStart идёт через `bash -c`, а не `bash -lc` (дефект B3 живого
 * деплоя InstaSlider, 2026-09-01). Шелл здесь нужен — команда приходит из
 * конфига проекта и бывает составной (`npm run migrate && node dist/server.js`).
 * А вот LOGIN-шелл не нужен и активно вредит, по двум причинам:
 *
 *  1. Шум в журнале. Под `ProtectHome=yes` (SANDBOX_DIRECTIVES) домашний
 *     каталог сервиса ему же и недоступен, поэтому `-l` писал
 *     «/bin/bash: /home/fd-<проект>/.bash_profile: Permission denied» на КАЖДОМ
 *     старте каждого юнита — строка, которую при разборе инцидента
 *     читают как настоящую проблему и ищут её причину.
 *  2. PATH. `/etc/profile` в Debian БЕЗУСЛОВНО перезаписывает PATH — то есть
 *     login-шелл стирал `venvBin` и `extraPath`, которые юнит объявляет
 *     строкой `Environment=PATH=`. После правки PATH юнита авторитетен.
 *
 * Что этого теряет: `~/.bashrc`/`~/.profile` сайта — но они и так были
 * нечитаемы под ProtectHome, то есть ни один живой сервис на них опираться
 * не мог. Нужен свой каталог в PATH — это поле `extraPath`.
 */
export function renderUnit(spec: UnitSpec): string {
  validateServiceName(spec.serviceName);
  if (spec.startCmd.includes('\n')) {
    throw new Error('startCmd must be a single line');
  }
  if (!UNIX_USER_RE.test(spec.runUser)) {
    throw new Error(`Invalid run user: "${spec.runUser}"`);
  }
  if (spec.runUser !== spec.expectedRunUser) {
    throw new Error(
      `Refusing to generate a unit for ${spec.runUser}: project services must run as ${spec.expectedRunUser}`,
    );
  }
  // The schema also rejects these, but this is the security-critical layer: a
  // unit is only ever written through renderUnit, so enforcing it here means no
  // future call path (a migration, a backfill, frostdeploy.json) can produce
  // `User=root` for a service whose ExecStart is attacker-controlled repo
  // content (AUDIT MED-HIGH).
  if (isForbiddenRunUser(spec.runUser)) {
    throw new Error(
      `Refusing to generate a unit that runs as "${spec.runUser}": per-site isolation requires an unprivileged user`,
    );
  }
  if (spec.memMax && !MEM_MAX_RE.test(spec.memMax)) {
    throw new Error(`Invalid memMax: "${spec.memMax}" (expected like 512M, 2G)`);
  }
  if (spec.cpuQuota && !CPU_QUOTA_RE.test(spec.cpuQuota)) {
    throw new Error(`Invalid cpuQuota: "${spec.cpuQuota}" (expected like 50%)`);
  }

  const path = [
    ...(spec.venvBin ? [spec.venvBin] : []),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    ...(spec.extraPath ? [spec.extraPath] : []),
  ];
  const envLines = [
    `EnvironmentFile=${spec.envFilePath}`,
    spec.runtime === 'node' ? 'Environment=NODE_ENV=production' : '',
    spec.runtime === 'python' ? 'Environment=PYTHONUNBUFFERED=1' : '',
    spec.port != null ? `Environment=PORT=${spec.port}` : '',
    // The platform's bind contract: health checks curl 127.0.0.1:<port> and
    // Caddy dials 127.0.0.1:<port>, but frameworks that default their bind
    // address to the *name* "localhost" (Astro/Nitro/SvelteKit standalone
    // servers) let Node resolve it — and with verbatim DNS ordering that can
    // yield ::1 only, so the app listens on IPv6 while the panel and the proxy
    // knock on IPv4 and every health check fails against a живой процесс.
    // HOST is the conventional bind-address variable those servers honour.
    // EnvironmentFile= overrides Environment= in systemd, so a service-level
    // HOST in the panel env still wins for the rare app that needs 0.0.0.0.
    spec.port != null ? 'Environment=HOST=127.0.0.1' : '',
    `Environment=PATH=${path.join(':')}`,
  ]
    .filter(Boolean)
    .join('\n');
  const limits = [
    spec.limitNofile ? `LimitNOFILE=${spec.limitNofile}` : '',
    spec.memMax ? `MemoryMax=${spec.memMax}` : '',
    spec.cpuQuota ? `CPUQuota=${spec.cpuQuota}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  // ─── Почему в [Unit] нет ни порядка старта, ни Slice= ──────────────────────
  //
  // Два разбора, оба заканчиваются «сегодня — нет», и оба здесь, а не в
  // отдельном документе: следующий, кто соберётся это добавить, придёт именно
  // сюда.
  //
  // 1. ПОРЯДОК СТАРТА СЕРВИСОВ (спека мультисервиса R2, §14).
  //
  // Сервисы проекта стартуют параллельно, в юните только `After=network.target`.
  // Добавить зависимость НЕ ИЗ ЧЕГО: объявить её негде. `serviceEntrySchema`
  // (`packages/shared/src/config/frostdeploy-config.ts`) — `.strict()`, поля
  // вида `dependsOn` в нём нет, и в таблице `services` соответствующей колонки
  // тоже. Сама спека R2 фиксирует это как решение v1, а не как упущение.
  //
  // Соблазн вывести порядок из `services.sortOrder` — отвергнут. Эта колонка
  // хранит ПОРЯДОК ОБЪЯВЛЕНИЯ в `frostdeploy.json` (её читает `pickPrimaryOf`),
  // а порядок объявления — не утверждение о зависимости. Вывести из него
  // `After=` значило бы завести связь, которой владелец не просил и которую
  // нигде не видно: перестановка двух строк в конфиге меняла бы поведение
  // старта, а остановленный первый сервис задерживал бы остальные.
  //
  // Если/когда поле появится — ВЫБОР ДИРЕКТИВЫ уже взвешен, чтобы его не
  // взвешивали заново:
  //   * `Requires=` — НЕТ. Он роняет зависимый юнит вместе с ведущим: упал
  //     воркер — встал и сайт. Для «сайт + бот», ради которых R2 и написан,
  //     это строго хуже параллельного старта, потому что превращает отказ
  //     одного сервиса в отказ проекта целиком.
  //   * `After=` — ДА, это и есть «порядок старта». Он влияет ТОЛЬКО на
  //     очерёдность и ничего не роняет; ровно то, что просит R2.
  //   * `Wants=` — ДА, вместе с `After=`, если нужно ещё и подтягивать
  //     ведущий сервис. Мягкая связь: ведущий не поднялся — зависимый всё
  //     равно стартует.
  // То есть `After=` (+`Wants=` по желанию), и никогда `Requires=` — если
  // только в контракте не появится явное «мой сервис БЕССМЫСЛЕН без того».
  //
  // 2. CGROUP-СЛАЙСЫ НА КЛИЕНТА (§6.2). `MemoryMax`/`CPUQuota` ниже задаются
  // per-service, `Slice=` не ставится нигде.
  //
  // Слайс на клиента требует ответа на вопрос «что такое клиент», а модели
  // клиента в базе фактически НЕТ. Таблица `clients` существует, и у
  // `projects` есть `client_id` — но это placeholder: ни одного маршрута,
  // создающего клиента, ни одного экрана, ни одного места, где `client_id`
  // получает непустое значение. Группировать по колонке, которая всегда
  // `null`, — значит положить ВСЕ проекты хоста в один слайс, а это строго
  // хуже сегодняшнего: разогнавшийся проект съедал бы общий бюджет чужих
  // клиентов вместо своего собственного.
  //
  // Что нужно завести, чтобы это стало осмысленным (ни одного пункта нет
  // сегодня): CRUD клиентов (маршруты + экран), присвоение `client_id` при
  // создании/правке проекта, лимиты на клиенте (`clients.mem_max`,
  // `clients.cpu_quota`), установка самого `.slice`-юнита на хост — а её
  // `fd-install-unit` сегодня не умеет: он проверяет имя как `fd-*` сервиса и
  // ничего не знает о слайсах. Плюс порядок в пайплайне: слайс обязан
  // существовать ДО первого старта юнита, который в него встаёт.
  //
  // Достижимая середина, которая НЕ требует модели клиента, — слайс на
  // ПРОЕКТ: сегодня проект из трёх сервисов получает `MemoryMax` трижды, то
  // есть втрое больше объявленного бюджета. Здесь не сделано намеренно:
  // `UnitSpec` строит `deploy-pipeline.ts`, и поле, которое никто не
  // заполняет, — мёртвый код, а не задел.
  return `[Unit]
Description=FrostDeploy app: ${spec.serviceName}
After=network.target

[Service]
Type=simple
User=${spec.runUser}
WorkingDirectory=${spec.workingDir}
# bash -c, no login shell (see renderUnit); the command comes from project config
ExecStart=/bin/bash -c '${spec.startCmd.replaceAll("'", `'\\''`)}'
${restartPolicy(spec.role)}
RestartSec=3
${envLines}
${limits ? `${limits}\n` : ''}\
${SANDBOX_DIRECTIVES}
ReadWritePaths=${spec.writablePaths.join(' ')}
SyslogIdentifier=${spec.serviceName}

[Install]
WantedBy=multi-user.target
`;
}

/**
 * Root-owned validating helper installed by scripts/harden-host.sh.
 *
 * Replaces the old `sudo tee /etc/systemd/system/fd-*.service`. That grant
 * bounded the unit's FILENAME via a sudoers glob, but the unit's CONTENT arrives
 * on stdin where sudoers cannot constrain anything — so any code running as the
 * deploy user (including a `postinstall` script from an untrusted customer
 * repository) could write `User=root` with an arbitrary `ExecStart` and start it.
 * That was the CRITICAL finding of the 2026-07-30 audit, confirmed exploitable
 * on the live control plane. The helper re-validates in code what a glob cannot:
 * an explicit non-root `User=`, exactly one `ExecStart=`, no `ExecStartPre`/
 * capability/`LD_*` escapes, and every path inside an allowed project root.
 */
function unitHelper(): string {
  // Overridable ONLY so the e2e suites can substitute a stub that writes into a
  // temp FD_UNIT_DIR. Not a weakening: the sudoers whitelist pins the absolute
  // path, so pointing this elsewhere makes sudo refuse rather than run anything.
  return process.env.FD_UNIT_HELPER || '/usr/local/lib/frostdeploy/fd-install-unit';
}

function systemctlHelper(): string {
  return process.env.FD_SYSTEMCTL_HELPER || '/usr/local/lib/frostdeploy/fd-systemctl';
}

export async function installUnit(executor: Executor, spec: UnitSpec): Promise<void> {
  const content = renderUnit(spec);
  // The helper does its own daemon-reload; the unit body travels over stdin so
  // it never touches a command line (nor the process table).
  await executor.exec('sudo', [unitHelper(), spec.serviceName], { stdin: content });
}

export async function removeUnit(executor: Executor, serviceName: string): Promise<void> {
  validateServiceName(serviceName);
  // stop → disable → rm → daemon-reload, all inside the helper so the whitelist
  // needs no `rm` grant (a glob'd `rm` was another traversal vector).
  await executor.exec('sudo', [unitHelper(), '--remove', serviceName], {
    allowNonZero: true,
  });
}

export async function restartUnit(executor: Executor, serviceName: string): Promise<void> {
  validateServiceName(serviceName);
  await executor.exec('sudo', [systemctlHelper(), 'restart', serviceName]);
}

export async function enableUnit(executor: Executor, serviceName: string): Promise<void> {
  validateServiceName(serviceName);
  await executor.exec('sudo', [systemctlHelper(), 'enable', serviceName]);
}

export async function stopUnit(executor: Executor, serviceName: string): Promise<void> {
  validateServiceName(serviceName);
  await executor.exec('sudo', [systemctlHelper(), 'stop', serviceName], { allowNonZero: true });
}

export async function unitStatus(executor: Executor, serviceName: string): Promise<string> {
  validateServiceName(serviceName);
  const result = await executor.exec('systemctl', ['is-active', serviceName], {
    allowNonZero: true,
  });
  return result.stdout.trim() || 'unknown';
}

/**
 * Parse `systemctl show` key=value output into a map.
 *
 * NEVER use `--value` with several -p properties and positional parsing:
 * systemd does NOT honour the request order — live systemd 252 prints
 * NRestarts BEFORE ActiveState/SubState, so `--value` line positions misread
 * one property as another. Наблюдалось вживую (Les-Mubles, 2026-08-12):
 * счётчик «268» распарсился как ActiveState, и здоровый воркер провалил
 * healthcheck, откатив успешный деплой. Key=value is the only stable form.
 */
function parseShowProps(stdout: string): Map<string, string> {
  const props = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) props.set(line.slice(0, i), line.slice(i + 1));
  }
  return props;
}

/**
 * Snapshot of `systemctl show` used by the worker healthcheck (Task 1.4) —
 * ActiveState/SubState distinguish "running" from "activating"/"failed", and
 * NRestarts flags a crash-looping worker even while ActiveState=active.
 */
export async function unitProps(
  executor: Executor,
  serviceName: string,
): Promise<{ activeState: string; subState: string; nRestarts: number }> {
  validateServiceName(serviceName);
  const result = await executor.exec(
    'systemctl',
    ['show', serviceName, '-p', 'ActiveState,SubState,NRestarts'],
    { allowNonZero: true },
  );
  const props = parseShowProps(result.stdout);
  return {
    activeState: props.get('ActiveState') || 'unknown',
    subState: props.get('SubState') || 'unknown',
    nRestarts: Number(props.get('NRestarts')) || 0,
  };
}

export interface UnitDetail {
  activeState: string;
  subState: string;
  nRestarts: number;
  /** MemoryCurrent in bytes; null when unset ('[not set]') or an implausible sentinel. */
  memoryBytes: number | null;
  /** Raw ActiveEnterTimestamp (e.g. "Thu 2024-01-01 10:00:00 UTC"); null when never active. */
  activeSince: string | null;
}

/**
 * Richer `systemctl show` snapshot for the service detail page's live
 * "Процесс" panel (Task 4.2) — same mechanism as `unitProps` but also pulls
 * MemoryCurrent/ActiveEnterTimestamp. Kept as a separate function (not an
 * extension of `unitProps`) so the deploy pipeline's tight worker-healthcheck
 * polling loop keeps its minimal 3-property call/shape unchanged.
 * Short timeout: this is called on every UI poll of the service page, not
 * from the deploy pipeline — a hung SSH session must not pile up.
 */
export async function unitDetailedProps(
  executor: Executor,
  serviceName: string,
): Promise<UnitDetail> {
  validateServiceName(serviceName);
  const result = await executor.exec(
    'systemctl',
    [
      'show',
      serviceName,
      '-p',
      'ActiveState,SubState,NRestarts,MemoryCurrent,ActiveEnterTimestamp',
    ],
    { allowNonZero: true, timeout: 8_000 },
  );
  const props = parseShowProps(result.stdout);
  const memRaw = props.get('MemoryCurrent') ?? '';
  const memNum = /^\d+$/.test(memRaw) ? Number(memRaw) : NaN;
  // systemd prints "[not set]" when the property is unlimited/unavailable,
  // and cgroup v1 hosts report the u64-max sentinel (~1.8e19) for the same
  // thing — neither is a real byte count. Number() on the sentinel loses
  // precision without throwing, so treat anything past a plausible RAM size
  // (Number.MAX_SAFE_INTEGER, ~9 petabytes) as unset rather than showing it.
  const memoryBytes = Number.isFinite(memNum) && memNum <= Number.MAX_SAFE_INTEGER ? memNum : null;
  return {
    activeState: props.get('ActiveState') || 'unknown',
    subState: props.get('SubState') || 'unknown',
    nRestarts: Number(props.get('NRestarts')) || 0,
    memoryBytes,
    activeSince: props.get('ActiveEnterTimestamp') || null,
  };
}
