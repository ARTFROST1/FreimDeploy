// Автоустановка браузера съёмщика превью на хосте панели (ROADMAP §3.12,
// решение владельца 06.09.2026; секция 9 в scripts/harden-host.sh —
// screenshot_autoinstall_run/screenshot_autoinstall_decision, в самом конце
// скрипта, ПОСЛЕ verification gate).
//
// Зачем файл существует. До этой волны браузер ставился ТОЛЬКО ручной
// командой `sudo fd-screenshot-setup --install`, и продакшн 203.31.40.195
// неделями простоял без превью именно потому, что этот формально
// обязательный шаг никто не выполнил — панель молча писала в журнал «На
// хосте панели нет браузера», неотличимо от любой другой штатной деградации.
// Теперь harden-host.sh (который и так зовётся каждым `frostdeploy update` —
// prepare-host.sh) звонит в ту же команду сам, best-effort.
//
// Ревью (opus, граница поставки, 06.09.2026) добавило: закачка ограничена по
// времени (I1), блок перенесён в конец скрипта — ПОСЛЕ sudoers и остальной
// базовой линии, а не до неё (I2, иначе Ctrl-C на закачке оставлял
// полузахардненный хост), идемпотентность требует БРАУЗЕР И ЮЗЕРА, а не
// только браузер (I3 — иначе осиротевшая группа/снесённый юзер держат
// skip:already-installed навечно), а отказ переживает следующий update
// файлом-сентинелом (I4).
//
// По образцу harden-swap.test.ts (секция 3d): вмешательство на ЧУЖОМ сервере
// проверяется не только «поставил», но и «не поставил» — не хост панели, по
// флагу отказа, при нехватке памяти под MemoryMax=1G юнита, когда браузер и
// юзер уже стоят. Вся политика — одна чистая функция, её и гоняем настоящей.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const HARDEN = path.join(ROOT, 'scripts', 'harden-host.sh');
const PREPARE = path.join(ROOT, 'scripts', 'prepare-host.sh');
const BOOTSTRAP = path.join(ROOT, 'scripts', 'bootstrap-server.sh');
const SCREENSHOT_SETUP = path.join(ROOT, 'scripts', 'fd-screenshot-setup');
const harden = readFileSync(HARDEN, 'utf8');
const prepare = readFileSync(PREPARE, 'utf8');
const bootstrap = readFileSync(BOOTSTRAP, 'utf8');
const screenshotSetup = readFileSync(SCREENSHOT_SETUP, 'utf8');

/** Извлекает ТЕЛО функции `name() { ... }` из произвольного bash-источника. */
function fnIn(source: string, label: string, name: string): string {
  const m = source.match(new RegExp(`\\n${name}\\(\\) \\{\\n([\\s\\S]*?)\\n\\}\\n`));
  if (!m) throw new Error(`${name}() не найдена в ${label}`);
  return `${name}() {\n${m[1]}\n}`;
}

function fn(name: string): string {
  return fnIn(harden, 'harden-host.sh', name);
}

function screenshotFn(name: string): string {
  return fnIn(screenshotSetup, 'fd-screenshot-setup', name);
}

/**
 * Только исполняемые строки — комментарии объясняют в том числе то, чего в
 * коде НЕТ (например почему числа именно такие), и полнотекстовый поиск по
 * ним даёт полый замок: строку убрали из кода, а тест остаётся зелёным,
 * потому что та же строка есть в соседнем комментарии (найдено ре-ревью,
 * N1 — то же самое, что уже отловлено для секции 3d в harden-swap.test.ts).
 */
function codeOnly(source: string): string {
  return source
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n');
}

/** Константа-порог из самого скрипта — не копия (та же, что у swap, 3d). */
function constant(name: string): string {
  const m = harden.match(new RegExp(`^${name}=(\\S+)`, 'm'));
  if (!m) throw new Error(`${name} не найдена в harden-host.sh`);
  return m[1];
}

function bash(body: string): { status: number; out: string } {
  const r = spawnSync('bash', ['-c', body], { encoding: 'utf8' });
  return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

/**
 * Настоящая функция решения из harden-host.sh, гоняем как есть.
 * statusUser по умолчанию 'no' — большинство кейсов матрицы про память/флаги
 * не зависят от него; тесты I3 передают его явно.
 */
function decide(
  panelHost: 0 | 1,
  optOut: 0 | 1,
  memKib: number,
  statusBrowser: string,
  statusUser: 'yes' | 'no' = 'no',
): string {
  const r = bash(
    [
      'set -euo pipefail',
      `SWAP_LOW_MEM_KIB=${constant('SWAP_LOW_MEM_KIB')}`,
      fn('screenshot_autoinstall_decision'),
      `screenshot_autoinstall_decision ${panelHost} ${optOut} ${memKib} ${JSON.stringify(statusBrowser)} ${statusUser}`,
    ].join('\n'),
  );
  if (r.status !== 0) throw new Error(`screenshot_autoinstall_decision упала:\n${r.out}`);
  return r.out.trim();
}

const GIB_KIB = 1024 * 1024;
const LOW_MEM_KIB = 1536 * 1024; // константа из секции 3d, переиспользована секцией 9

describe('harden-host.sh 9 — screenshot_autoinstall_decision', () => {
  it('не хост панели → skip, при любой памяти и пустом браузере', () => {
    expect(decide(0, 0, 4 * GIB_KIB, '')).toBe('skip:not-panel-host');
  });

  it('хост панели, но --no-screenshots/FD_NO_SCREENSHOTS (или сентинел) → skip:opted-out', () => {
    expect(decide(1, 1, 4 * GIB_KIB, '')).toBe('skip:opted-out');
  });

  it('мало памяти (< 1.5 ГиБ, порог общий со swap) → skip:low-mem', () => {
    expect(decide(1, 0, 960 * 1024, '')).toBe('skip:low-mem');
  });

  it('порог строгий: ровно 1.5 ГиБ уже достаточно для install', () => {
    expect(decide(1, 0, LOW_MEM_KIB, '')).toBe('install');
    expect(decide(1, 0, LOW_MEM_KIB - 1, '')).toBe('skip:low-mem');
  });

  it('браузер И юзер уже есть → skip:already-installed', () => {
    expect(decide(1, 0, 4 * GIB_KIB, '/usr/bin/chromium', 'yes')).toBe('skip:already-installed');
  });

  // I3: зеркальные недоустановленные состояния — идемпотентность не должна
  // залипать навечно на одном только "browser" из --status.
  it('I3: браузер есть, юзера нет (осиротевшая группа/снесённый юзер) → install (retry), а не already-installed', () => {
    expect(decide(1, 0, 4 * GIB_KIB, '/usr/bin/chromium', 'no')).toBe('install');
  });

  it('I3: юзер есть, браузера нет (снесли руками, юзер остался) → install, а не already-installed', () => {
    expect(decide(1, 0, 4 * GIB_KIB, '', 'yes')).toBe('install');
  });

  it('всё хорошо: хост панели, не opt-out, памяти хватает, ничего не стоит → install', () => {
    expect(decide(1, 0, 4 * GIB_KIB, '')).toBe('install');
  });

  it('гейт not-panel-host проверяется ПЕРВЫМ — опережает opt-out, память и статус', () => {
    // Управляемый сервер не должен получить ни одной другой причины skip:
    // not-panel-host обязан выиграть у всех, даже когда opt-out тоже стоит.
    expect(decide(0, 1, 100, 'x', 'yes')).toBe('skip:not-panel-host');
  });
});

describe('harden-host.sh — проводка секции 9 (автоустановка)', () => {
  it('usage упоминает --panel-host и --no-screenshots (по образцу --no-swap)', () => {
    expect(harden).toMatch(/--panel-host\s+этот вызов/);
    expect(harden).toMatch(/--no-screenshots\s+не ставить браузер/);
  });

  it('флаги реально парсятся и переключают состояние', () => {
    expect(harden).toMatch(/--panel-host\)\s+PANEL_HOST=true/);
    expect(harden).toMatch(/--no-screenshots\)\s+INSTALL_SCREENSHOTS=false/);
    expect(harden).toMatch(/FD_PANEL_HOST/);
    expect(harden).toMatch(/FD_NO_SCREENSHOTS/);
  });

  // I1/I2: границы времени — timeout вокруг ВСЕГО --install (apt-get у него
  // своих таймаутов не имеет), а не только у curl внутри fd-screenshot-setup.
  it('вызов --install ограничен по времени (timeout) и никогда не фатален', () => {
    // `-k 60` и `</dev/null` добавлены после зависания продакшна 06.09.2026
    // (§3.63): TERM без добивки apt может пережить, а stdin из /dev/null
    // не даёт интерактивному хуку заблокировать обновление вовсе.
    expect(harden).toMatch(/timeout -k 60 900 "\$\{SCREENSHOT_SETUP_BIN\}" --install/);
    expect(harden).toMatch(/sudo fd-screenshot-setup --install/);
  });

  // I2/M4: SIGINT (130) — честный выход, а не «осечка» наравне с сетевой.
  it('SIGINT (rc=130) распознаётся отдельно и завершает скрипт этим же кодом', () => {
    const runBody = fn('screenshot_autoinstall_run');
    expect(runBody).toMatch(/130\)[\s\S]{0,500}exit 130/);
  });

  // I2: таймаут (rc=124, `timeout` истёк) — своя, отличимая от общей, причина.
  it('таймаут (rc=124) получает отдельное сообщение', () => {
    const runBody = fn('screenshot_autoinstall_run');
    expect(runBody).toMatch(/124\)[\s\S]{0,200}15 минут/);
  });

  it('решение опирается на SWAP_LOW_MEM_KIB секции 3d, а не на свою копию порога', () => {
    const decisionBody = fn('screenshot_autoinstall_decision');
    expect(decisionBody).toMatch(/SWAP_LOW_MEM_KIB/);
    expect(decisionBody).not.toMatch(/1572864/); // не задублированное магическое число
  });

  // I2: блок обязан жить ПОСЛЕ verification gate, а не до sudoers (8c) — иначе
  // зависшая закачка/Ctrl-C оставляют хост полузахардненным.
  it('автоустановка вызывается после verification gate, а не до sudoers (8c)', () => {
    const sudoersAt = harden.indexOf('# 8c. sudoers');
    const gateAt = harden.indexOf('section "9. Проверка (verification gate)"');
    // Ищем именно ВЫЗОВ (голое имя на своей строке), а не определение функции
    // (`screenshot_autoinstall_run() {`) — определение живёт в начале секции
    // 9, а вызовы — внутри dry-run ветки и в самом конце реального пути.
    const firstCallMatch = harden.match(/^\s*screenshot_autoinstall_run\s*$/m);
    expect(sudoersAt).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(sudoersAt);
    expect(firstCallMatch).not.toBeNull();
    expect(firstCallMatch!.index!).toBeGreaterThan(gateAt);

    // И главное свойство I2: ПОСЛЕДНИЙ вызов (реальный, не dry-run путь) стоит
    // после итогового pass/fail-отчёта — после строки, которую печатает
    // "всё прошло", а не до неё.
    const lastCallAt = harden.lastIndexOf('screenshot_autoinstall_run');
    const summaryAt = harden.indexOf('базовая линия безопасности применена, все проверки прошли');
    expect(summaryAt).toBeGreaterThan(-1);
    expect(lastCallAt).toBeGreaterThan(summaryAt);
  });

  // M2: install_helper в DRY_RUN ничего не пишет на диск — молчать о
  // планируемой автоустановке в этом случае было бы неверно.
  it('DRY RUN печатает план даже когда бинарник ещё не существует (SCREENSHOT_SETUP_STAGED)', () => {
    expect(harden).toMatch(/SCREENSHOT_SETUP_STAGED/);
    expect(harden).toMatch(/DRY_RUN.*SCREENSHOT_SETUP_STAGED|SCREENSHOT_SETUP_STAGED.*DRY_RUN/s);
  });
});

// Блок в самом начале секции 9 (top-level, ДО определения функций) — заводит
// SCREENSHOT_OPT_OUT_FILE и пишет его при явном отказе. Вырезаем этот кусок
// ОТДЕЛЬНО от screenshot_autoinstall_run: он живёт раньше по файлу, и это
// единственный способ проверить ЗАПИСЬ и ЧТЕНИЕ каждую в своём куске текста,
// а не рисковать тем, что одна из проверок ложно зацепится за другую.
function screenshotOptOutSetupBlock(): string {
  const start = harden.indexOf('SCREENSHOT_OPT_OUT_FILE="/etc/frostdeploy/no-screenshots"');
  const end = harden.indexOf('screenshot_autoinstall_run() {');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(
      'не нашёл блок инициализации SCREENSHOT_OPT_OUT_FILE перед screenshot_autoinstall_run()',
    );
  }
  return codeOnly(harden.slice(start, end));
}

describe('I4 — сентинел отказа переживает следующий update', () => {
  it('harden-host.sh пишет /etc/frostdeploy/no-screenshots при явном отказе (блок ДО screenshot_autoinstall_run)', () => {
    const setupBlock = screenshotOptOutSetupBlock();
    expect(setupBlock).toMatch(/"\$\{INSTALL_SCREENSHOTS\}" == "false"/);
    // Сама запись — по образцу N2: неудача не должна ронять harden-host.sh
    // под `set -e` (это происходит ДО verification gate).
    expect(setupBlock).toMatch(/: > "\$\{SCREENSHOT_OPT_OUT_FILE\}"/);
  });

  // N1: было проверено ПО ВСЕМУ файлу — совпадало с блоком ЗАПИСИ (тот же
  // литерал), и удаление ЧТЕНИЯ из screenshot_autoinstall_run не роняло тест.
  // Теперь смотрим строго в ТЕЛО функции, комментарии вырезаны.
  it('screenshot_autoinstall_run ЧИТАЕТ сентинел как часть opt-out (файл существует → skip:opted-out)', () => {
    const runBody = codeOnly(fn('screenshot_autoinstall_run'));
    expect(runBody).toMatch(/\[\[ -f "\$\{SCREENSHOT_OPT_OUT_FILE\}" \]\]/);
  });

  it('fd-screenshot-setup --remove создаёт сентинел, --install его снимает', () => {
    expect(screenshotSetup).toMatch(/SCREENSHOT_OPT_OUT_FILE="\/etc\/frostdeploy\/no-screenshots"/);
    const removeBody = codeOnly(screenshotFn('cmd_remove'));
    const installBody = codeOnly(screenshotFn('cmd_install'));
    expect(removeBody).toMatch(/SCREENSHOT_OPT_OUT_FILE/);
    expect(installBody).toMatch(/rm -f "\$\{SCREENSHOT_OPT_OUT_FILE\}"/);
  });
});

/**
 * Зависание продакшна 203.31.40.195 (06.09.2026, разбор в ROADMAP §3.63).
 * `frostdeploy update`, запущенный из живого терминала владельца, встал в
 * хуках apt: `/var/log/dpkg.log` за это время пуст, у записи в
 * `history.log` нет `End-Date`, а та же команда без tty прошла за 24
 * секунды. `DEBIAN_FRONTEND` этого не ловит — apt-listchanges слушает свою
 * переменную, needrestart свою, а конфликт conffile спрашивает dpkg.
 * Последняя линия — отсоединённый stdin: читателя, которого мы не
 * предусмотрели, он гасит EOF'ом.
 */
describe('apt не имеет права ждать человека (зависание продакшна 06.09.2026)', () => {
  it('apt_get глушит apt-listchanges, needrestart и conffile-вопросы', () => {
    const body = codeOnly(screenshotFn('apt_get'));
    expect(body).toMatch(/DEBIAN_FRONTEND=noninteractive/);
    expect(body).toMatch(/APT_LISTCHANGES_FRONTEND=none/);
    expect(body).toMatch(/NEEDRESTART_MODE=a/);
    expect(body).toMatch(/--force-confdef/);
    expect(body).toMatch(/--force-confold/);
  });

  it('apt_get запускается с отсоединённым stdin — это и есть последняя линия', () => {
    expect(codeOnly(screenshotFn('apt_get'))).toMatch(/<\/dev\/null/);
  });

  it('установка пакетов в секции 1 harden-host тоже без tty и без пейджера', () => {
    const idx = harden.indexOf('apt-get install -y -qq "${NEED_PKGS[@]}"');
    expect(idx).toBeGreaterThan(-1);
    const block = codeOnly(harden.slice(idx - 300, idx + 200));
    expect(block).toMatch(/APT_LISTCHANGES_FRONTEND=none/);
    expect(block).toMatch(/<\/dev\/null/);
  });

  it('harden-host кладёт drop-in listchanges: frontend=text, а не pager', () => {
    expect(harden).toMatch(/install_file \/etc\/apt\/listchanges\.conf\.d\/90-frostdeploy\.conf/);
    const idx = harden.indexOf('/etc/apt/listchanges.conf.d/90-frostdeploy.conf');
    expect(harden.slice(idx, idx + 200)).toMatch(/frontend=text/);
  });

  it('вызов --install: timeout с добивкой (-k) и stdin из /dev/null', () => {
    const runBody = codeOnly(fn('screenshot_autoinstall_run'));
    expect(runBody).toMatch(
      /timeout -k 60 900 "\$\{SCREENSHOT_SETUP_BIN\}" --install <\/dev\/null/,
    );
  });

  it('fd-screenshot-setup передаёт сигнал детям, а не умирает в одиночку', () => {
    // Без этого `timeout` убьёт только сам скрипт, а apt-get переживёт его
    // вместе с блокировкой dpkg — следующий update упрётся в чужой lock.
    expect(codeOnly(screenshotSetup)).toMatch(/pkill -TERM -P \$\$/);
    expect(codeOnly(screenshotSetup)).toMatch(/trap 'kill_children; exit 143' TERM/);
  });
});

describe('I1 — закачка и apt ограничены по времени', () => {
  // N1: было проверено по ВСЕМУ файлу — каждый флаг дублирован в комментарии
  // над самой командой (объясняющем, почему выбрано именно это число), и
  // снятие флага с РЕАЛЬНОЙ команды curl не роняло тест. Теперь: тело
  // download_browser, комментарии вырезаны — единственный источник этих
  // строк тогда сама команда curl.
  it('curl в download_browser несёт connect-timeout/max-time/speed-limit/speed-time', () => {
    const body = codeOnly(screenshotFn('download_browser'));
    expect(body).toMatch(/^\s*curl /m); // страховка: сама команда никуда не делась
    expect(body).toMatch(/--connect-timeout 10/);
    expect(body).toMatch(/--max-time 900/);
    expect(body).toMatch(/--speed-limit 10240/);
    expect(body).toMatch(/--speed-time 60/);
  });

  it('apt_get несёт DPkg::Lock::Timeout, чтобы не падать мгновенно на unattended-upgrades', () => {
    const body = codeOnly(screenshotFn('apt_get'));
    expect(body).toMatch(/-o DPkg::Lock::Timeout=60/);
  });
});

describe('прокладка --panel-host: у prepare-host есть, у bootstrap-server нет', () => {
  it('prepare-host.sh передаёт --panel-host в вызов harden-host.sh', () => {
    const call = prepare.match(/bash "\$\{HARDEN_SH\}"[^\n]*/);
    expect(call).not.toBeNull();
    expect(call?.[0]).toMatch(/--panel-host/);
  });

  it('bootstrap-server.sh НЕ передаёт --panel-host управляемым серверам', () => {
    expect(bootstrap).not.toMatch(/--panel-host/);
  });
});
