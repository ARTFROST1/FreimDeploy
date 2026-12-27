import { describe, it, expect } from 'vitest';
import {
  SCAN_SCRIPT,
  parseScan,
  parsePorts,
  recommendProfile,
  requiredTools,
  missingTools,
} from '../server-scanner.js';

// A FASTPANEL box: nginx on 80/443, mail, MariaDB, panel on 7777, foreign
// users, no node. This is the exact case §13 exists for.
const FASTPANEL_RAW = `###OS###
PRETTY_NAME="Ubuntu 24.04.1 LTS"
ID=ubuntu
###SYSTEMD###
yes
###PORTS###
LISTEN 0      511          0.0.0.0:80         0.0.0.0:*
LISTEN 0      511          0.0.0.0:443        0.0.0.0:*
LISTEN 0      128          0.0.0.0:22         0.0.0.0:*
LISTEN 0      100          127.0.0.1:25       0.0.0.0:*
LISTEN 0      70           127.0.0.1:3306     0.0.0.0:*
LISTEN 0      128          0.0.0.0:7777       0.0.0.0:*
###PORTSP###
LISTEN 0      511          0.0.0.0:80         0.0.0.0:*    users:(("nginx",pid=812,fd=6))
LISTEN 0      511          0.0.0.0:443        0.0.0.0:*    users:(("nginx",pid=812,fd=8))
LISTEN 0      128          0.0.0.0:22         0.0.0.0:*    users:(("sshd",pid=701,fd=3))
LISTEN 0      100          127.0.0.1:25       0.0.0.0:*    users:(("exim4",pid=940,fd=5))
LISTEN 0      70           127.0.0.1:3306     0.0.0.0:*    users:(("mariadbd",pid=1001,fd=20))
LISTEN 0      128          0.0.0.0:7777       0.0.0.0:*    users:(("fastpanel2",pid=655,fd=10))
###WEBPROC###
nginx
###WEBVER###
nginx=nginx version: nginx/1.24.0 (Ubuntu)
caddy=
apache=
###FIREWALL###
ufw_active=inactive
firewalld_active=
ufw_status=
iptables=
###PANEL###
/usr/local/fastpanel2
/etc/nginx/fastpanel2
/var/www/fastuser
###PANELPROC###
fastpanel2
###TOOLING###
node=
npm=
pnpm=
git=git version 2.43.0
rsync=rsync  version 3.2.7  protocol version 31
curl=curl 8.5.0 (x86_64-pc-linux-gnu)
###USERS###
fastuser:/var/www/fastuser
client1:/var/www/client1
###SUDO###
no
###END###`;

// A clean fresh Debian VPS — nothing on the web ports, no panel, ufw on.
const CLEAN_RAW = `###OS###
PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"
ID=debian
###SYSTEMD###
yes
###PORTS###
LISTEN 0      128          0.0.0.0:22         0.0.0.0:*
LISTEN 0      128             [::]:22            [::]:*
###PORTSP###
###WEBPROC###
###WEBVER###
nginx=nginx: command not found
caddy=
apache=
###FIREWALL###
ufw_active=active
firewalld_active=
ufw_status=Status: active
iptables=
###PANEL###
###PANELPROC###
###TOOLING###
node=v22.4.0
npm=10.8.1
pnpm=
git=git version 2.39.2
rsync=rsync  version 3.2.7  protocol version 31
curl=curl 8.5.0
###USERS###
###SUDO###
yes
###END###`;

describe('parsePorts', () => {
  it('parses ss listener lines with process names', () => {
    const ports = parsePorts(['LISTEN 0 511 0.0.0.0:80 0.0.0.0:* users:(("nginx",pid=812,fd=6))']);
    expect(ports).toEqual([{ address: '0.0.0.0', port: 80, process: 'nginx' }]);
  });
  it('parses IPv6 listeners', () => {
    const ports = parsePorts(['LISTEN 0 128 [::]:443 [::]:*']);
    expect(ports[0]).toEqual({ address: '[::]', port: 443, process: null });
  });
  it('parses netstat-style program column', () => {
    const ports = parsePorts(['tcp 0 0 0.0.0.0:8080 0.0.0.0:* LISTEN 1234/node']);
    expect(ports[0]).toMatchObject({ port: 8080, process: 'node' });
  });
  it('skips non-listener / header noise', () => {
    expect(parsePorts(['', 'State Recv-Q Send-Q Local', 'garbage'])).toEqual([]);
  });
});

describe('parseScan — FASTPANEL server', () => {
  const scan = parseScan(FASTPANEL_RAW);

  it('reads OS + systemd', () => {
    expect(scan.os.pretty).toBe('Ubuntu 24.04.1 LTS');
    expect(scan.os.systemd).toBe(true);
  });
  it('detects nginx owning 80 and 443', () => {
    expect(scan.webServer.kind).toBe('nginx');
    expect(scan.webServer.owns80).toBe(true);
    expect(scan.webServer.owns443).toBe(true);
    expect(scan.webServer.version).toContain('nginx/1.24.0');
  });
  it('detects FASTPANEL from filesystem signatures', () => {
    expect(scan.controlPanel.kind).toBe('fastpanel');
    expect(scan.controlPanel.evidence).toContain('/usr/local/fastpanel2');
  });
  it('finds the foreign per-domain users', () => {
    expect(scan.users).toHaveLength(2);
    expect(scan.users[0]).toEqual({ name: 'fastuser', home: '/var/www/fastuser' });
  });
  it('reports node missing but git/rsync present', () => {
    expect(scan.tooling.node).toBeNull();
    expect(scan.tooling.git).toContain('2.43.0');
    expect(scan.tooling.rsync).toContain('3.2.7');
  });
  it('cannot read ufw without root → firewall none/unknown, not a false "off"', () => {
    // Фикстура старой формы — без `iptables_ok`; поведение не изменилось.
    expect(scan.firewall.kind).toBe('none');
  });
  it('sudo is not available non-interactively', () => {
    expect(scan.sudo.nonInteractive).toBe(false);
  });

  it('recommends GUEST and blocks owner', () => {
    const rec = recommendProfile(scan);
    expect(rec.profile).toBe('guest');
    expect(rec.ownerBlocked).toBe(true);
    expect(rec.reasons.join(' ')).toMatch(/80\/443/);
    expect(rec.reasons.join(' ')).toMatch(/fastpanel/);
  });
});

describe('parseScan — clean fresh server', () => {
  const scan = parseScan(CLEAN_RAW);

  it('falls back to non-process port listing when PORTSP is empty', () => {
    expect(scan.ports.every((p) => p.port === 22)).toBe(true);
    expect(scan.webServer.owns80).toBe(false);
    expect(scan.webServer.owns443).toBe(false);
  });
  it('web server is none (and ignores the "command not found" version noise)', () => {
    expect(scan.webServer.kind).toBe('none');
    expect(scan.webServer.version).toBeNull();
  });
  it('detects active ufw', () => {
    expect(scan.firewall.kind).toBe('ufw');
    expect(scan.firewall.active).toBe(true);
  });
  it('no control panel', () => {
    expect(scan.controlPanel.kind).toBe('none');
  });
  it('recommends OWNER', () => {
    const rec = recommendProfile(scan);
    expect(rec.profile).toBe('owner');
    expect(rec.ownerBlocked).toBe(false);
  });
});

// Real output captured from the live FASTPANEL server 5.188.26.236 (2026-07-22).
// nginx fronts apache2 (classic FASTPANEL), ~20 per-domain users, mail/FTP/DB,
// node absent. This is the calibration fixture — parsers must handle it exactly.
const REAL_FASTPANEL_RAW = `###OS###
PRETTY_NAME="Ubuntu 24.04.4 LTS"
ID=ubuntu
###SYSTEMD###
yes
###PORTSP###
LISTEN    0         4096              127.0.0.53%lo:53         0.0.0.0:*    users:(("systemd-resolve",pid=352,fd=15))
LISTEN    0         4096                  127.0.0.1:5501       0.0.0.0:*    users:(("fastpanel",pid=51312,fd=9))
LISTEN    0         511                     0.0.0.0:7777       0.0.0.0:*    users:(("fastpanel2-ngin",pid=1208067,fd=9),("fastpanel2-ngin",pid=1582,fd=9))
LISTEN    0         511                   127.0.0.1:81         0.0.0.0:*    users:(("apache2",pid=1318424,fd=3),("apache2",pid=71975,fd=3))
LISTEN    0         100                     0.0.0.0:993        0.0.0.0:*    users:(("dovecot",pid=1874,fd=42))
LISTEN    0         20                      0.0.0.0:587        0.0.0.0:*    users:(("exim4",pid=1864,fd=9))
LISTEN    0         128                     0.0.0.0:22         0.0.0.0:*    users:(("sshd",pid=908,fd=3))
LISTEN    0         80                    127.0.0.1:3306       0.0.0.0:*    users:(("mariadbd",pid=1105,fd=64))
LISTEN    0         511                     0.0.0.0:8888       0.0.0.0:*    users:(("fastpanel2-ngin",pid=1208067,fd=8),("fastpanel2-ngin",pid=1582,fd=8))
LISTEN    0         511                5.188.26.236:443        0.0.0.0:*    users:(("nginx",pid=1302896,fd=9),("nginx",pid=1570,fd=9))
LISTEN    0         511                5.188.26.236:80         0.0.0.0:*    users:(("nginx",pid=1302896,fd=8),("nginx",pid=1570,fd=8))
LISTEN    0         128                           *:21               *:*    users:(("proftpd",pid=1146963,fd=0))
LISTEN    0         511          [2a01:5a60:11::b9]:443           [::]:*    users:(("nginx",pid=1302896,fd=11),("nginx",pid=1570,fd=11))
LISTEN    0         511          [2a01:5a60:11::b9]:80            [::]:*    users:(("nginx",pid=1302896,fd=10),("nginx",pid=1570,fd=10))
###WEBPROC###
nginx
apache2
###WEBVER###
nginx=nginx version: nginx/1.28.2
caddy=
apache=Server version: Apache/2.4.58 (Ubuntu)
###FIREWALL###
ufw_active=inactive
firewalld_active=inactive
ufw_status=
iptables=
###PANEL###
/usr/local/fastpanel2
/var/www/fastuser
###PANELPROC###
fastpanel2
###TOOLING###
node=
npm=
pnpm=
git=git version 2.43.0
rsync=rsync  version 3.2.7  protocol version 31
curl=curl 8.5.0 (x86_64-pc-linux-gnu)
###USERS###
ubuntu:/home/ubuntu
fastuser:/var/www/fastuser/data
zaopobeda.com:/var/www/zaopobeda.com/data
www-root:/var/www/www-root/data
vkyhne:/var/www/vkyhne/data
vira:/var/www/vira/data
td-kmc.ru:/var/www/td-kmc.ru/data
newkristall.ru:/var/www/newkristall.ru/data
negabarit:/var/www/negabarit/data
global:/var/www/global/data
foniks.ru:/var/www/foniks.ru/data
dikvicms.ru:/var/www/dikvicms.ru/data
dikvi.ru:/var/www/dikvi.ru/data
avtogruzservis:/var/www/avtogruzservis/data
yacoderu230:/var/www/yacoderu230/data
creative_sol_usr:/var/www/creative_sol_usr/data
perkon23_ru_usr:/var/www/perkon23_ru_usr/data
plazmorez_kr_usr:/var/www/plazmorez_kr_usr/data
stalservis_k_usr:/var/www/stalservis_k_usr/data
stalservis_k_usr49:/var/www/stalservis_k_usr49/data
###SUDO###
yes
###END###`;

describe('parseScan — REAL FASTPANEL server (5.188.26.236)', () => {
  const scan = parseScan(REAL_FASTPANEL_RAW);

  it('picks nginx as the web server (fronting apache2), owning 80 and 443', () => {
    expect(scan.webServer.kind).toBe('nginx');
    expect(scan.webServer.owns80).toBe(true);
    expect(scan.webServer.owns443).toBe(true);
    expect(scan.webServer.version).toContain('nginx/1.28.2');
  });
  it('handles the %lo interface suffix and *:21 / IPv6 [..]:443 listeners', () => {
    expect(scan.ports.find((p) => p.port === 53)?.address).toBe('127.0.0.53%lo');
    expect(scan.ports.find((p) => p.port === 21)?.process).toBe('proftpd');
    const v6 = scan.ports.find((p) => p.address === '[2a01:5a60:11::b9]' && p.port === 443);
    expect(v6?.process).toBe('nginx');
  });
  it('detects FASTPANEL', () => {
    expect(scan.controlPanel.kind).toBe('fastpanel');
  });
  it('parses per-domain users, including usernames that are domains', () => {
    expect(scan.users.length).toBe(20);
    const dikvi = scan.users.find((u) => u.name === 'dikvi.ru');
    expect(dikvi?.home).toBe('/var/www/dikvi.ru/data');
  });
  it('reports node missing (build must happen off-server or via their node-executor)', () => {
    expect(scan.tooling.node).toBeNull();
    expect(scan.tooling.rsync).toContain('3.2.7');
  });
  it('recommends GUEST and blocks owner — the whole point of §13', () => {
    const rec = recommendProfile(scan);
    expect(rec.profile).toBe('guest');
    expect(rec.ownerBlocked).toBe(true);
    expect(rec.reasons.join(' ')).toMatch(/nginx/);
    expect(rec.reasons.join(' ')).toMatch(/fastpanel/);
  });
});

// Regression: a FrostDeploy-managed OWNER server runs OUR Caddy on 80/443.
// This must NOT be read as "foreign prod" and must NOT flip to guest.
const OWNER_CADDY_RAW = `###OS###
PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"
###SYSTEMD###
yes
###PORTSP###
LISTEN 0 4096 *:443 *:* users:(("caddy",pid=700,fd=9))
LISTEN 0 4096 *:80 *:* users:(("caddy",pid=700,fd=8))
LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=600,fd=3))
###WEBPROC###
caddy
###WEBVER###
nginx=
caddy=v2.8.4 h1:xxxx
apache=
###PANEL###
###TOOLING###
node=v22.4.0
git=git version 2.39.2
rsync=rsync 3.2.7
###USERS###
deploy:/home/deploy
###SUDO###
yes
###FDMARKER###
yes
###END###`;

describe('parseScan — OWNER server with our own Caddy (regression)', () => {
  const scan = parseScan(OWNER_CADDY_RAW);

  it('does NOT detect a control panel (no pgrep -f self-match)', () => {
    expect(scan.controlPanel.kind).toBe('none');
  });
  it('recognizes Caddy on 80/443 as our substrate, not foreign prod', () => {
    expect(scan.webServer.kind).toBe('caddy');
    expect(scan.webServer.owns80).toBe(true);
  });
  it('marks the server as managed by us (found /srv/frostdeploy)', () => {
    expect(scan.managedByUs).toBe(true);
  });
  it('recommends OWNER (not blocked) — this is the bug the user hit', () => {
    const rec = recommendProfile(scan);
    expect(rec.profile).toBe('owner');
    expect(rec.ownerBlocked).toBe(false);
    expect(rec.reasons.join(' ')).toMatch(/Caddy/);
  });
});

describe('recommendProfile — foreign Caddy without our marker (AUDIT T3.11)', () => {
  it('BLOCKS owner when Caddy owns 80/443 but /srv/frostdeploy is absent', () => {
    // Same as our owner box, but this server was NOT bootstrapped by us.
    const foreignCaddy = parseScan(
      OWNER_CADDY_RAW.replace('###FDMARKER###\nyes', '###FDMARKER###\nno'),
    );
    expect(foreignCaddy.webServer.kind).toBe('caddy');
    expect(foreignCaddy.managedByUs).toBe(false);
    const rec = recommendProfile(foreignCaddy);
    expect(rec.ownerBlocked).toBe(true);
    expect(rec.profile).toBe('guest');
    expect(rec.reasons.join(' ')).toMatch(/чужим веб-сервером/);
  });
});

describe('recommendProfile — edge cases', () => {
  it('blocks owner when 80 is busy even if the process is invisible', () => {
    const scan = parseScan(`###PORTS###
LISTEN 0 511 0.0.0.0:80 0.0.0.0:*
###END###`);
    expect(scan.webServer.kind).toBe('unknown');
    const rec = recommendProfile(scan);
    expect(rec.ownerBlocked).toBe(true);
    expect(rec.profile).toBe('guest');
  });
  it('detects firewalld', () => {
    const scan = parseScan(`###FIREWALL###
ufw_active=
firewalld_active=active
ufw_status=
###END###`);
    expect(scan.firewall.kind).toBe('firewalld');
    expect(scan.firewall.active).toBe(true);
  });
  it('detects iptables rules', () => {
    const scan = parseScan(`###FIREWALL###
ufw_status=
iptables=-A INPUT -p tcp --dport 22 -j ACCEPT
###END###`);
    expect(scan.firewall.kind).toBe('iptables');
  });
  it('warns when systemd is missing on an otherwise clean server', () => {
    const scan = parseScan(`###SYSTEMD###
no
###END###`);
    const rec = recommendProfile(scan);
    expect(rec.profile).toBe('owner');
    expect(rec.reasons.join(' ')).toMatch(/systemd/);
  });
});

describe('requiredTools / missingTools (AUDIT T2.7)', () => {
  it('owner needs the full toolchain', () => {
    expect(requiredTools('owner')).toEqual(['node', 'caddy', 'git', 'rsync']);
  });
  it('guest needs only rsync (no caddy/node/git on foreign infra)', () => {
    expect(requiredTools('guest')).toEqual(['rsync']);
  });
  it('a guest with no caddy/node is still complete as long as rsync is present', () => {
    const facts = { node: 'missing', caddy: 'missing', git: 'missing', rsync: 'rsync 3.2.7' };
    expect(missingTools(facts, 'guest')).toEqual([]);
    // The very same server would be blocked in owner mode.
    expect(missingTools(facts, 'owner')).toEqual(['node', 'caddy', 'git']);
  });
  it('a guest missing rsync is reported incomplete', () => {
    expect(missingTools({ rsync: 'missing' }, 'guest')).toEqual(['rsync']);
  });
});

/**
 * Контракт САМОГО скрипта скана (живой отказ 2026-09-04).
 *
 * Скан 157 падал по таймауту в 45 с три раза из трёх при здоровом сервере:
 * `pnpm` там — шим corepack, а corepack спрашивает «скачать версию?» и ждёт
 * ответа. Скан идёт через `ssh -tt`, то есть с настоящим терминалом, — вопрос
 * печатается и висит.
 *
 * Ровно этот урок в продукте УЖЕ был выучен: `deploy-pipeline.ts` выставляет
 * `COREPACK_ENABLE_DOWNLOAD_PROMPT=0` с комментарием «вместо честного отказа
 * получается тишина до таймаута шага». До сканера он просто не доехал —
 * поэтому проверка теперь и здесь.
 */
describe('SCAN_SCRIPT — диагностика не спрашивает и не висит', () => {
  // SCAN_SCRIPT — уже собранная строка, а не массив.
  const script = SCAN_SCRIPT;

  it('интерактивность выключена до первой команды', () => {
    expect(script).toContain('COREPACK_ENABLE_DOWNLOAD_PROMPT=0');
    expect(script).toContain('CI=1');
    // Именно ДО: переменная, выставленная после probe, ничего не спасает.
    expect(script.indexOf('COREPACK_ENABLE_DOWNLOAD_PROMPT')).toBeLessThan(
      script.indexOf('pnpm -v'),
    );
  });

  it('каждая проба версии ограничена по времени', () => {
    // Причину лечит переменная выше, а класс — вот это: следующий инструмент,
    // который решит спросить или полезть в сеть, стоит скану секунды, а не
    // весь бюджет.
    for (const tool of ['node -v', 'npm -v', 'pnpm -v', 'git --version']) {
      expect(script).toContain(`timeout 5 ${tool}`);
    }
  });

  it('ни одна проба версии не осталась без timeout', () => {
    const bare = script
      .split('\n')
      .filter((l) => /\$\((?!timeout )[a-z0-9-]+ (-v|--version|version)\b/.test(l));
    expect(bare, `без timeout: ${bare.join(' | ')}`).toEqual([]);
  });
});

/**
 * PLT-F27 (2026-09-05). На стенде 157 панель показывала «Файрвол: не
 * обнаружен» — на машине с активным ufw и политикой INPUT DROP. Замер под
 * учёткой панели объяснил всё сразу:
 *
 *   ufw_active=inactive      ← юнит одноразовый: накатил правила и вышел
 *   firewalld_active=inactive
 *   ufw_status=[]            ← нужен root
 *   iptables=[]              ← нужен root
 *
 * То есть все четыре пробы молчали не потому, что файрвола нет, а потому что
 * посмотреть было нечем. А панель делала из молчания УТВЕРЖДЕНИЕ.
 */
describe('detectFirewall — «нет» и «не смогли посмотреть» это разные ответы', () => {
  function firewallOf(lines: string[]) {
    return parseScan(['###FIREWALL###', ...lines, '###TOOLING###', 'node=v22.0.0'].join('\n'))
      .firewall;
  }

  it('видит ufw по его собственному сохранённому состоянию, когда юнит inactive', () => {
    // Дословно то, что вернул стенд 157 под учёткой панели.
    const fw = firewallOf([
      'ufw_active=inactive',
      'firewalld_active=inactive',
      'ufw_status=',
      'iptables=',
      'ufw_conf=ENABLED=yes',
      'iptables_ok=no',
    ]);
    expect(fw.kind).toBe('ufw');
    expect(fw.active).toBe(true);
  });

  it('ufw.conf говорит "выключен" — это не повод объявлять его включённым', () => {
    const fw = firewallOf([
      'ufw_active=inactive',
      'ufw_status=',
      'iptables=',
      'ufw_conf=ENABLED=no',
      'iptables_ok=no',
    ]);
    expect(fw.kind).not.toBe('ufw');
  });

  /**
   * Главная развилка. Смотреть не смогли → так и говорим; сказать «нет»
   * значило бы успокоить владельца насчёт того, чего мы не проверяли.
   */
  it('таблицы не читаются и следов ufw нет → unknown, а не none', () => {
    const fw = firewallOf([
      'ufw_active=inactive',
      'firewalld_active=inactive',
      'ufw_status=',
      'iptables=',
      'ufw_conf=',
      'iptables_ok=no',
    ]);
    expect(fw.kind).toBe('unknown');
    expect(fw.active).toBe(false);
  });

  it('таблицы прочитаны и пусты → это уже честное none', () => {
    const fw = firewallOf([
      'ufw_active=inactive',
      'firewalld_active=inactive',
      'ufw_status=',
      'iptables=',
      'ufw_conf=',
      'iptables_ok=yes',
    ]);
    expect(fw.kind).toBe('none');
  });

  it('прямой ответ ufw по-прежнему главнее косвенных признаков', () => {
    const fw = firewallOf([
      'ufw_status=Status: inactive',
      'ufw_conf=ENABLED=yes',
      'iptables_ok=no',
    ]);
    // `ufw status` под root — самый достоверный источник: он про СЕЙЧАС, а
    // конфиг про «что накатится при загрузке».
    expect(fw.kind).toBe('ufw');
    expect(fw.active).toBe(false);
  });
});

/**
 * Пробы обязаны быть в самом скрипте, а не только в разборе: разбор без строки
 * в скрипте — это ветка, которая никогда не выполнится на живом сервере.
 */
describe('SCAN_SCRIPT — пробы файрвола, доступные без root', () => {
  const script = SCAN_SCRIPT;

  it('читает сохранённое состояние ufw', () => {
    expect(script).toContain('/etc/ufw/ufw.conf');
    expect(script).toContain('ufw_conf=');
  });

  it('отдельно сообщает, удалось ли вообще прочитать таблицы', () => {
    expect(script).toContain('iptables_ok=');
  });
});
