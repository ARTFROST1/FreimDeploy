import type {
  ServerScan,
  ProfileRecommendation,
  PortListener,
  WebServerKind,
  ControlPanelKind,
} from '@fd/shared';
import type { Executor } from '../lib/executor/index.js';

/**
 * Read-only pre-flight scanner (doc/V2-PLAN.md §13.1). Inventories a server
 * BEFORE the panel writes anything, so it can recommend an ownership profile
 * and refuse `owner` on a machine already running someone else's production.
 *
 * STRICTLY READ-ONLY: every command below only reads state (ss, ufw status,
 * systemctl is-active, ls/test, --version, getent, sudo -n). Nothing here
 * installs, writes, restarts, or otherwise mutates the target. Do not add a
 * mutating command to SCAN_SCRIPT.
 */

// One batched script — labelled sections, each command guarded so a single
// failure never aborts the scan. No `${` (would break the JS template) and no
// backticks (would break it too) — bash uses $(...) and $VAR only.
/** Экспортируется ради контрактного теста: он проверяет сам текст скрипта. */
export const SCAN_SCRIPT = [
  'set +e',
  /**
   * Диагностика не имеет права ЗАДАВАТЬ ВОПРОСЫ и не имеет права висеть.
   *
   * Живой отказ 2026-09-04: скан 157 падал по таймауту в 45 с, три раза из
   * трёх, при полностью здоровом сервере — быстрая проверка того же хоста
   * отвечала за 1.7 с. Виновником оказался `pnpm -v`: на этом сервере `pnpm`
   * это ШИМ COREPACK (`/usr/bin/pnpm → corepack/dist/pnpm.js`), а corepack при
   * `COREPACK_ENABLE_DOWNLOAD_PROMPT=1` спрашивает «скачать такую-то версию?»
   * и ЖДЁТ ОТВЕТА. Скан идёт через `ssh -tt`, то есть с настоящим
   * терминалом, — corepack его видит, печатает вопрос и висит до нашего
   * таймаута. Под root того же сервера та же команда отвечала за 0.97 с:
   * версия там уже была скачана, вопроса не возникало.
   *
   * Отсюда две страховки, и нужны обе:
   *   1) `COREPACK_ENABLE_DOWNLOAD_PROMPT=0` и `CI=1` — инструмент обязан
   *      ОТКАЗАТЬСЯ, а не спросить. Это лечит причину;
   *   2) `probe()` ниже оборачивает КАЖДЫЙ вызов в `timeout` — это лечит
   *      класс: любой следующий инструмент, который решит о чём-нибудь
   *      спросить или полезть в сеть, стоит скану пять секунд, а не весь
   *      бюджет.
   */
  'export COREPACK_ENABLE_DOWNLOAD_PROMPT=0',
  'export CI=1',
  'export DEBIAN_FRONTEND=noninteractive',
  "echo '###OS###'",
  "grep -E '^(PRETTY_NAME|ID)=' /etc/os-release 2>/dev/null",
  "echo '###SYSTEMD###'",
  'if [ -d /run/systemd/system ]; then echo yes; else echo no; fi',
  "echo '###PORTS###'",
  'ss -tlnH 2>/dev/null || netstat -tlnp 2>/dev/null',
  "echo '###PORTSP###'",
  'ss -tlnpH 2>/dev/null',
  "echo '###WEBPROC###'",
  'for p in nginx caddy apache2 httpd; do pgrep -x "$p" >/dev/null 2>&1 && echo "$p"; done',
  "echo '###WEBVER###'",
  'echo "nginx=$(timeout 5 nginx -v 2>&1 | head -1)"',
  'echo "caddy=$(timeout 5 caddy version 2>/dev/null | head -1)"',
  'echo "apache=$(timeout 5 apache2 -v 2>/dev/null | head -1)$(timeout 5 httpd -v 2>/dev/null | head -1)"',
  "echo '###FIREWALL###'",
  'echo "ufw_active=$(systemctl is-active ufw 2>/dev/null)"',
  'echo "firewalld_active=$(systemctl is-active firewalld 2>/dev/null)"',
  'echo "ufw_status=$(ufw status 2>/dev/null | head -1)"',
  'echo "iptables=$(iptables -S 2>/dev/null | grep -vE \'^-P (INPUT|FORWARD|OUTPUT) ACCEPT$\' | head -1)"',
  /**
   * PLT-F27. Две строки, которые отличают «файрвола нет» от «мы не смогли
   * посмотреть»: и `ufw status`, и `iptables -S` требуют root, а панель ходит
   * на сервер обычным пользователем. На захардненном 157 обе молчали, обе
   * unit-проверки честно отвечали `inactive` (правила ufw живут в ядре, а юнит
   * запускается один раз при загрузке) — и панель показывала «Файрвол: не
   * обнаружен» на машине с политикой INPUT DROP.
   *
   * `ufw.conf` — собственное сохранённое состояние ufw, то самое, что пишет
   * `ufw enable` и читает загрузочный юнит; оно доступно на чтение всем
   * (0644, проверено на стенде). `iptables_ok` отвечает не на вопрос «есть ли
   * правила», а на вопрос «удалось ли вообще спросить»: без него пустой вывод
   * под root (файрвола правда нет) и пустой вывод без root (не видно)
   * неразличимы.
   */
  'echo "ufw_conf=$(grep -iE \'^ENABLED=\' /etc/ufw/ufw.conf 2>/dev/null | head -1)"',
  'echo "iptables_ok=$(iptables -S >/dev/null 2>&1 && echo yes || echo no)"',
  "echo '###PANEL###'",
  // Detect panels by on-disk signatures only. (pgrep -f would self-match: the
  // scan script's own command line contains these names.)
  'for d in /usr/local/fastpanel2 /etc/nginx/fastpanel2 /var/www/fastuser /usr/local/mgr5 /usr/local/psa /opt/psa /usr/local/cpanel /var/cpanel /www/server/panel /usr/local/CyberCP; do if [ -e "$d" ]; then echo "$d"; fi; done',
  "echo '###TOOLING###'",
  // Каждая версия — через `timeout`: см. разбор в шапке скрипта. Пять секунд
  // с запасом хватает любому `--version`; всё, что не уложилось, честно
  // отвечает пустотой, и сервер описывается без этой строки вместо того,
  // чтобы не описаться вовсе.
  'echo "node=$(timeout 5 node -v 2>/dev/null)"',
  'echo "npm=$(timeout 5 npm -v 2>/dev/null)"',
  'echo "pnpm=$(timeout 5 pnpm -v 2>/dev/null)"',
  'echo "git=$(timeout 5 git --version 2>/dev/null)"',
  'echo "rsync=$(timeout 5 rsync --version 2>/dev/null | head -1)"',
  'echo "curl=$(timeout 5 curl --version 2>/dev/null | head -1)"',
  "echo '###USERS###'",
  'getent passwd 2>/dev/null | awk -F: \'$3>=1000 && $3<65534 {print $1":"$6}\'',
  "echo '###SUDO###'",
  'if sudo -n true 2>/dev/null; then echo yes; else echo no; fi',
  "echo '###FDMARKER###'",
  // Our bootstrap creates /srv/frostdeploy. Its presence means we own this box,
  // so a Caddy on 80/443 is ours (AUDIT T3.11).
  'if [ -d /srv/frostdeploy ]; then echo yes; else echo no; fi',
  "echo '###END###'",
].join('\n');

export type ParsedScan = Omit<ServerScan, 'scannedAt' | 'recommendation'>;

/** Signature → panel kind. Order matters only for evidence grouping. */
const PANEL_SIGNATURES: { match: RegExp; kind: ControlPanelKind }[] = [
  { match: /fastpanel2|fastuser|fpaneld/, kind: 'fastpanel' },
  { match: /mgr5|ispmgr/, kind: 'ispmanager' },
  { match: /psa|sw-engine/, kind: 'plesk' },
  { match: /cpanel|cpsrvd/, kind: 'cpanel' },
  { match: /server\/panel/, kind: 'aapanel' },
  { match: /CyberCP|lscpd/, kind: 'cyberpanel' },
];

function splitSections(raw: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  let cur = '';
  for (const line of raw.split('\n')) {
    const m = line.match(/^###(\w+)###$/);
    if (m) {
      cur = m[1]!;
      out[cur] = [];
      continue;
    }
    if (cur) out[cur]!.push(line);
  }
  return out;
}

/** Parse `key=value` lines into a map (empty value → ''). */
function kvMap(lines: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of lines) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  return out;
}

/** Parse `ss -tln[p]` (and best-effort netstat) listener lines. */
export function parsePorts(lines: string[]): PortListener[] {
  const out: PortListener[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    // ss: State Recv-Q Send-Q Local Peer [Process]; netstat: Proto R S Local Foreign State PID/Prog
    const local = parts[3];
    if (!local || !local.includes(':')) continue;
    const colon = local.lastIndexOf(':');
    const port = Number(local.slice(colon + 1));
    if (!Number.isInteger(port) || port <= 0) continue;
    const address = local.slice(0, colon) || '*';
    // Process: ss form users:(("nginx",... — or netstat form 1234/nginx
    const proc =
      line.match(/users:\(\("([^"]+)"/)?.[1] ?? line.match(/\s\d+\/(\S+)\s*$/)?.[1] ?? null;
    out.push({ address, port, process: proc });
  }
  return out;
}

function detectWebServer(
  ports: PortListener[],
  webProcLines: string[],
  ver: Record<string, string>,
): ParsedScan['webServer'] {
  const owns80 = ports.some((p) => p.port === 80);
  const owns443 = ports.some((p) => p.port === 443);

  const running = new Set(
    webProcLines
      .map((l) => l.trim())
      .filter(Boolean)
      .map((n) => (n === 'apache2' || n === 'httpd' ? 'apache' : n)),
  );

  // Prefer whoever actually holds a web port
  const webPortProc = ports
    .filter((p) => p.port === 80 || p.port === 443)
    .map((p) => p.process)
    .find(Boolean);

  let kind: WebServerKind = 'none';
  const norm = (n: string) => (n === 'apache2' || n === 'httpd' ? 'apache' : n);
  if (webPortProc && ['nginx', 'caddy', 'apache', 'apache2', 'httpd'].includes(webPortProc)) {
    kind = norm(webPortProc) as WebServerKind;
  } else if (running.has('nginx')) kind = 'nginx';
  else if (running.has('apache')) kind = 'apache';
  else if (running.has('caddy')) kind = 'caddy';
  else if (owns80 || owns443) kind = 'unknown';

  let version: string | null = null;
  if (kind === 'nginx') version = ver.nginx || null;
  else if (kind === 'caddy') version = ver.caddy || null;
  else if (kind === 'apache') version = ver.apache || null;

  return { kind, version: version && version.length ? version : null, owns80, owns443 };
}

/**
 * Что за файрвол на сервере — и, отдельно, смогли ли мы это выяснить (PLT-F27).
 *
 * Порядок проб — от самой достоверной к самой косвенной. Последняя развилка
 * важнее всех остальных: `'none'` — это УТВЕРЖДЕНИЕ «файрвола нет», и делать
 * его, не сумев посмотреть, нельзя. Обе прямые пробы (`ufw status`,
 * `iptables -S`) требуют root, а панель ходит обычным пользователем; молчание
 * в этом случае означает «не видно», а не «пусто».
 */
function detectFirewall(fw: Record<string, string>): ParsedScan['firewall'] {
  const ufwStatus = fw.ufw_status ?? '';
  if (ufwStatus.startsWith('Status:')) {
    const active = /active/i.test(ufwStatus) && !/inactive/i.test(ufwStatus);
    return { kind: 'ufw', active, summary: ufwStatus };
  }
  if (fw.firewalld_active === 'active') {
    return { kind: 'firewalld', active: true, summary: 'firewalld active' };
  }
  if (fw.iptables && fw.iptables.length > 0) {
    return { kind: 'iptables', active: true, summary: fw.iptables };
  }
  if (fw.ufw_active === 'active') {
    return { kind: 'ufw', active: true, summary: 'ufw active' };
  }
  /**
   * Сохранённое состояние самого ufw. Юнит `ufw` при этом СПОКОЙНО может быть
   * `inactive`: он одноразовый — накатывает правила при загрузке и завершается,
   * а правила остаются в ядре. Именно на этом панель и ошибалась.
   */
  if (/^ENABLED=yes$/i.test((fw.ufw_conf ?? '').trim())) {
    return { kind: 'ufw', active: true, summary: 'ufw enabled (/etc/ufw/ufw.conf)' };
  }
  // Спросить не удалось — так и говорим. `iptables_ok=no` бывает ровно тогда,
  // когда у нас нет прав смотреть таблицы.
  if (fw.iptables_ok === 'no') {
    return { kind: 'unknown', active: false, summary: null };
  }
  return { kind: 'none', active: false, summary: null };
}

function detectPanel(pathLines: string[]): ParsedScan['controlPanel'] {
  const evidence = pathLines.map((l) => l.trim()).filter(Boolean);
  for (const sig of PANEL_SIGNATURES) {
    if (evidence.some((e) => sig.match.test(e))) {
      return {
        kind: sig.kind,
        evidence: evidence.filter((e) => sig.match.test(e)),
      };
    }
  }
  return { kind: 'none', evidence: [] };
}

export function parseScan(raw: string): ParsedScan {
  const s = splitSections(raw);
  const osKv = kvMap(s.OS ?? []);
  const pretty = osKv.PRETTY_NAME?.replace(/^"|"$/g, '') ?? null;
  const systemd = (s.SYSTEMD?.[0] ?? '').trim() === 'yes';

  // Prefer the process-annotated listing when it produced anything (needs root)
  const portsWithProc = parsePorts(s.PORTSP ?? []);
  const ports = portsWithProc.length ? portsWithProc : parsePorts(s.PORTS ?? []);

  const ver = kvMap(s.WEBVER ?? []);
  const webServer = detectWebServer(ports, s.WEBPROC ?? [], ver);
  const firewall = detectFirewall(kvMap(s.FIREWALL ?? []));
  const controlPanel = detectPanel(s.PANEL ?? []);

  const t = kvMap(s.TOOLING ?? []);
  const orNull = (v: string | undefined) => (v && v.length ? v : null);
  const tooling = {
    node: orNull(t.node),
    npm: orNull(t.npm),
    pnpm: orNull(t.pnpm),
    git: orNull(t.git),
    rsync: orNull(t.rsync),
    curl: orNull(t.curl),
  };

  const users = (s.USERS ?? [])
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const i = l.indexOf(':');
      return { name: l.slice(0, i), home: l.slice(i + 1) };
    });

  const sudo = { nonInteractive: (s.SUDO?.[0] ?? '').trim() === 'yes' };
  const managedByUs = (s.FDMARKER?.[0] ?? '').trim() === 'yes';

  return {
    os: { pretty, systemd },
    ports,
    webServer,
    firewall,
    controlPanel,
    tooling,
    users,
    sudo,
    managedByUs,
  };
}

/**
 * Decide the ownership profile. `owner` is BLOCKED (unsafe) when the web ports
 * are already taken or a foreign control panel is present — running the
 * standard bootstrap there would break someone else's production.
 */
export function recommendProfile(s: ParsedScan): ProfileRecommendation {
  const reasons: string[] = [];
  let ownerBlocked = false;

  const webBusy = s.webServer.owns80 || s.webServer.owns443;
  // A Caddy on 80/443 is only OUR substrate when /srv/frostdeploy proves we
  // bootstrapped this box. A foreign server running its OWN Caddy has no such
  // marker, so it must still block owner — otherwise we'd fight the hoster's
  // Caddy (AUDIT T3.11). nginx/apache/unknown always signal foreign prod.
  const ourCaddy = s.webServer.kind === 'caddy' && s.managedByUs;
  const foreignWeb = webBusy && s.webServer.kind !== 'none' && !ourCaddy;

  if (foreignWeb) {
    ownerBlocked = true;
    const who = s.webServer.kind !== 'unknown' ? s.webServer.kind : 'другой процесс';
    reasons.push(
      `Порты 80/443 заняты чужим веб-сервером (${who}) — Caddy туда не встанет, а bootstrap сломал бы его.`,
    );
  }
  if (s.controlPanel.kind !== 'none') {
    ownerBlocked = true;
    reasons.push(
      `Обнаружена панель управления (${s.controlPanel.kind}) — сервером управляет другая система, на нём чужой прод. Трогать его инфраструктуру нельзя.`,
    );
  }
  if (ownerBlocked && s.users.length > 0) {
    reasons.push(
      `Найдено чужих пользователей с сайтами: ${s.users.length}. В guest-режиме панель ходит под непривилегированным юзером и только кладёт файлы.`,
    );
  }

  if (!ownerBlocked) {
    if (ourCaddy) {
      reasons.push(
        'На 80/443 работает наш Caddy (найдена /srv/frostdeploy) — этим сервером уже управляет панель (owner).',
      );
    } else {
      reasons.push(
        'Порты 80/443 свободны, чужих панелей нет — сервер можно взять под управление (owner).',
      );
    }
    if (!s.os.systemd) {
      reasons.push(
        'Внимание: systemd не обнаружен — для owner-режима он обязателен (systemd-юниты).',
      );
    }
  }

  // Guest mode retired 2026-08-13: a 'guest' recommendation now only means
  // "owner is unsafe here" — the UI no longer offers switching into guest.
  return { profile: ownerBlocked ? 'guest' : 'owner', ownerBlocked, reasons };
}

/**
 * The tools the panel must find on a server for it to be `online`, by profile.
 * Owner servers are fully managed (Caddy + systemd-run Node apps + git clones),
 * so all four are required. A guest server never runs any of those — the panel
 * builds on the control plane and only rsyncs the result in — so its sole hard
 * dependency is rsync (AUDIT T2.7).
 */
export function requiredTools(profile: 'owner' | 'guest'): string[] {
  // Guest mode retired 2026-08-13 — branch kept for existing rows; do not extend.
  return profile === 'guest' ? ['rsync'] : ['node', 'caddy', 'git', 'rsync'];
}

/** Given probe facts (`tool` → version | 'missing'), the required tools absent. */
export function missingTools(facts: Record<string, string>, profile: 'owner' | 'guest'): string[] {
  return requiredTools(profile).filter((t) => facts[t] === 'missing');
}

/** Run the read-only scan against a server through its executor. */
export async function scanServer(executor: Executor): Promise<ServerScan> {
  const result = await executor.execShell(SCAN_SCRIPT, { timeout: 45_000, allowNonZero: true });
  const parsed = parseScan(result.stdout);
  return {
    scannedAt: new Date().toISOString(),
    ...parsed,
    recommendation: recommendProfile(parsed),
  };
}
