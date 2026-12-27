import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  SCREENSHOT_BROWSER_CANDIDATES,
  SCREENSHOT_BROWSER_ENV,
  SCREENSHOT_FILE_EXT,
  SCREENSHOT_TIMEOUT_MS,
  SCREENSHOT_VENDORED_BROWSER,
  SCREENSHOT_VIEWPORT,
} from '../../packages/shared/src/constants/screenshot';

/**
 * СЪЁМЩИК ПРЕВЬЮ (ROADMAP §3.12) — шов между панелью и раннером.
 *
 * Зачем этот файл. Съёмка разрезана по границе привилегий: РЕШЕНИЕ принимает
 * панель (TypeScript — домен из своей БД, резолвинг, `isPrivateAddress`),
 * ЗАПУСК делает bash от непривилегированного `fd-screenshot`. Две половины
 * живут в разных мирах и друг друга не импортируют, поэтому единственная
 * страховка от расхождения — сверка СТРОК, вырезанных из настоящих файлов.
 * Разъедутся — панель будет молча не снимать при исправно установленном
 * браузере, и ни один другой тест этого не заметит: каждая сторона права
 * по-своему. Приём — как в `legacy-layout-contract.test.ts`.
 *
 * Вторая половина файла — поведенческая: настоящий `fd-screenshot-run`
 * гоняется во временном дереве с ПОДДЕЛЬНЫМ браузером. Она ловит то, что
 * никакой сверкой строк не поймать: обход каталога через идентификатор
 * задания, инъекцию второго MAP-правила через поля задания, разъезд хоста пина
 * с хостом съёмки и — главное — появление `--no-sandbox` в командной строке.
 */

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');

/**
 * Строки, которые РЕАЛЬНО что-то делают: без комментариев (и bash, и
 * systemd-юнит комментируют через `#`) и без строк-сообщений оператору.
 * Флаг `--no-sandbox` НАЗВАН и в объяснениях, и в предупреждении «мы не будем
 * его ставить» — запрет на упоминание превратил бы замок в запрет объяснять.
 */
const executableLines = (src: string) =>
  src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return t !== '' && !t.startsWith('#') && !t.startsWith('log_') && !t.startsWith('echo ');
    })
    .join('\n');

const SETUP = read('scripts/fd-screenshot-setup');
const RUNNER = read('scripts/fd-screenshot-run');
const UNIT = read('scripts/fd-screenshot@.service');
const SERVICE = read('server/src/services/screenshot-service.ts');

describe('контракт путей: bash ↔ packages/shared/src/constants/screenshot.ts', () => {
  it('оба скрипта знают ровно тот путь к скачанному браузеру, что и панель', () => {
    // Строка обязана стоять ДОСЛОВНО: любая «нормализация» (симлинк, другой
    // подкаталог) разводит стороны молча.
    expect(SETUP).toContain(`VENDORED_BROWSER="${SCREENSHOT_VENDORED_BROWSER}"`);
    expect(RUNNER).toContain(`VENDORED_BROWSER="${SCREENSHOT_VENDORED_BROWSER}"`);
  });

  it('переменная переопределения названа так же', () => {
    expect(RUNNER).toContain(`BROWSER_ENV_NAME="${SCREENSHOT_BROWSER_ENV}"`);
    expect(SETUP).toContain(`\${${SCREENSHOT_BROWSER_ENV}:-}`);
  });

  it('список кандидатов совпадает и по составу, и по ПОРЯДКУ', () => {
    // Порядок — часть контракта: панель отвечает интерфейсу «снимать есть чем»
    // по своему списку, а снимает раннер по своему. Разъедутся — панель
    // отчитается «браузер есть», а раннер его не найдёт.
    const block = RUNNER.match(/BROWSER_CANDIDATES=\(\n([\s\S]*?)\n\)/);
    expect(block, 'BROWSER_CANDIDATES не найден в fd-screenshot-run').toBeTruthy();
    const fromBash = block![1]
      .split('\n')
      .map((l) => l.trim().replace(/^"|"$/g, ''))
      .filter(Boolean)
      .map((l) => (l === '${VENDORED_BROWSER}' ? SCREENSHOT_VENDORED_BROWSER : l));
    expect(fromBash).toEqual([...SCREENSHOT_BROWSER_CANDIDATES]);
  });

  it('вьюпорт и таймаут — те же числа', () => {
    expect(RUNNER).toContain(`VIEWPORT_WIDTH=${SCREENSHOT_VIEWPORT.width}`);
    expect(RUNNER).toContain(`VIEWPORT_HEIGHT=${SCREENSHOT_VIEWPORT.height}`);
    expect(RUNNER).toContain(`TIMEOUT_MS=${SCREENSHOT_TIMEOUT_MS}`);
  });

  it('пин браузера — версия и sha256 в машиночитаемом виде', () => {
    // Формат пина проверяется, а не значение: значение меняет человек при
    // бампе, а вот пин, превратившийся в «latest», незаметно снимает единственную
    // проверку, которая стоит между чужим сервером и подменённым бинарником.
    expect(SETUP).toMatch(/^CHROME_VERSION="\d+\.\d+\.\d+\.\d+"$/m);
    expect(SETUP).toMatch(/^CHROME_SHA256="[0-9a-f]{64}"$/m);
    expect(SETUP).toContain('sha256sum');
    expect(SETUP).not.toContain('latest');
  });
});

/**
 * Формат задания — главный шов волны. Панель его СОБИРАЕТ, раннер РАЗБИРАЕТ, и
 * обе половины считают себя правыми. Сверяем literal-шаблон из TypeScript с
 * ключами, которые действительно разбирает bash.
 */
describe('контракт задания: панель пишет ровно то, что читает раннер', () => {
  it('панель собирает файл задания из четырёх ключей в известном виде', () => {
    expect(SERVICE).toContain(
      'return `mode=${job.mode}\\nurl=${job.url}\\nhost=${job.host}\\nip=${job.ip}\\n`;',
    );
  });

  it('раннер разбирает ровно эти четыре ключа и падает на пятом', () => {
    for (const key of ['mode', 'url', 'host', 'ip']) {
      expect(RUNNER).toMatch(new RegExp(`^\\s*${key}\\)`, 'm'));
    }
    expect(RUNNER).toContain('die "неизвестный ключ задания \'${key}\'"');
  });

  it('панель и раннер согласны про расширение файла задания', () => {
    expect(SERVICE).toContain('${jobId}.job');
    expect(RUNNER).toContain('JOB_FILE="${IN_DIR}/${JOB_ID}.job"');
  });

  it('панель и раннер согласны про имя инстанса юнита и путь канарейки', () => {
    expect(SERVICE).toContain("const UNIT_TEMPLATE = 'fd-screenshot@'");
    expect(SERVICE).toContain("const CANARY_PATH = '/fd-screenshot-canary'");
    expect(RUNNER).toContain('/fd-screenshot-canary$');
  });

  it('форма идентификатора задания одна и та же по обе стороны', () => {
    // Он становится и частью ПУТИ, и именем инстанса юнита. Разъедутся —
    // панель сгенерирует идентификатор, который раннер отвергнет, и съёмка
    // перестанет работать целиком.
    expect(SERVICE).toContain('/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/');
    expect(RUNNER).toContain('^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$');
  });

  it('панель НЕ запускает браузер сама — это и есть граница привилегий', () => {
    // Единственная причина, по которой у съёмки свой unix-юзер и свой юнит:
    // браузер исполняет чужой JavaScript, а процесс панели держит SSH-ключи ко
    // всем клиентским серверам. Вернуть запуск в панель — значит отменить
    // §3.12 целиком, поэтому запрет держится тестом, а не памятью.
    expect(SERVICE).not.toContain('puppeteer');
    expect(read('server/package.json')).not.toContain('puppeteer');
    expect(SERVICE).toContain("'/usr/local/lib/frostdeploy/fd-systemctl'");
  });
});

describe('изоляция: юнит fd-screenshot@.service', () => {
  it('роняет привилегии на отдельного юзера', () => {
    expect(UNIT).toMatch(/^User=fd-screenshot$/m);
    expect(UNIT).toMatch(/^Group=fd-screenshot$/m);
  });

  it('несёт NoNewPrivileges и пустой набор capabilities', () => {
    expect(UNIT).toMatch(/^NoNewPrivileges=yes$/m);
    expect(UNIT).toMatch(/^CapabilityBoundingSet=$/m);
    expect(UNIT).toMatch(/^AmbientCapabilities=$/m);
  });

  it('пишет РОВНО в каталог кадров и никуда больше', () => {
    const rw = UNIT.split('\n')
      .filter((l) => l.startsWith('ReadWritePaths='))
      .flatMap((l) => l.slice('ReadWritePaths='.length).trim().split(/\s+/));
    expect(rw).toEqual(['/var/lib/frostdeploy/screenshots/out']);
    expect(UNIT).toMatch(/^ProtectSystem=strict$/m);
  });

  /**
   * Три директивы, которые «ужесточают» юнит и при этом ЛОМАЮТ песочницу
   * Chrome — то есть делают ровно противоположное тому, ради чего этот юнит
   * существует. Их отсутствие держится тестом, потому что добавить любую из
   * них выглядит безобидным усилением, а последствие («песочница не
   * поднимается, давайте --no-sandbox») наступает не сразу.
   */
  it.each([
    ['RestrictNamespaces', 'песочница Chrome строится на user namespaces'],
    ['SystemCallFilter', 'готовые наборы systemd режут clone/unshare с флагами namespace'],
    ['MemoryDenyWriteExecute', 'V8 компилирует JS в машинный код на лету'],
    ['PrivateNetwork', 'снимаем чужой сайт по сети'],
  ])('НЕ содержит %s (%s)', (directive) => {
    expect(UNIT).not.toMatch(new RegExp(`^${directive}=`, 'm'));
  });

  it('режет link-local: метаданные облака — не то, что снимают в превью', () => {
    expect(UNIT).toMatch(/^IPAddressDeny=.*169\.254\.0\.0\/16/m);
  });

  it('НЕ режет петлю — иначе канарейка зеленела бы по неверной причине', () => {
    // Самопроверка периметра ходит именно на 127.0.0.1. Запрети мы петлю на
    // уровне юнита — «до слушателя не достучались» означало бы «юнит не
    // пустил», а не «резолвинг заперт», и замок превратился бы в заглушку.
    expect(UNIT).not.toMatch(/^IPAddressDeny=.*127\.0\.0\.0/m);
    expect(UNIT).not.toMatch(/^IPAddressAllow=127\./m);
  });

  it('запускает наш раннер, а не браузер напрямую', () => {
    expect(UNIT).toMatch(/^ExecStart=\/usr\/local\/lib\/frostdeploy\/fd-screenshot-run %i$/m);
    expect(UNIT).toMatch(/^Type=oneshot$/m);
  });
});

describe('песочница Chrome не выключается', () => {
  it.each([
    ['scripts/fd-screenshot-run', RUNNER],
    ['scripts/fd-screenshot-setup', SETUP],
    ['scripts/fd-screenshot@.service', UNIT],
  ])('%s не содержит --no-sandbox', (_name, source) => {
    // `--no-sandbox` — отказ от защиты ровно там, где она нужна больше всего:
    // в процессе исполняется ЧУЖОЙ JavaScript на хосте, где лежат SSH-ключи ко
    // всем клиентским серверам. Если песочница не поднимается, правильный ответ
    // — починить user namespaces (fd-screenshot-setup говорит, что именно
    // мешает), а не снять забор.
    //
    // Комментарии и сообщения оператору выброшены — см. executableLines.
    const code = executableLines(source);
    expect(code).not.toContain('--no-sandbox');
    expect(code).not.toContain('--disable-setuid-sandbox');
  });

  it('fd-screenshot-setup проверяет доступность user namespaces', () => {
    expect(SETUP).toContain('/proc/sys/user/max_user_namespaces');
    expect(SETUP).toContain('/proc/sys/kernel/unprivileged_userns_clone');
    expect(SETUP).toContain('apparmor_restrict_unprivileged_userns');
  });
});

describe('пин локали (BKP-F6)', () => {
  it.each(['scripts/fd-screenshot-setup', 'scripts/fd-screenshot-run'])(
    '%s экспортирует LC_ALL=C до первой проверки',
    (rel) => {
      const src = read(rel);
      const firstCode = src
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l !== '' && !l.startsWith('#') && l !== 'set -euo pipefail');
      expect(firstCode).toBe('export LC_ALL=C');
    },
  );
});

describe('поставка: файл, не попавший в список, не поедет никуда', () => {
  const SHIPPED = ['fd-screenshot-setup', 'fd-screenshot-run', 'fd-screenshot@.service'];

  it.each(SHIPPED)('scripts/dist/%s — симлинк на живой файл', (name) => {
    // build/assemble.sh копирует scripts/dist/*, а cp разыменовывает симлинки:
    // так копия остаётся ровно одна и не может разъехаться сама с собой.
    const link = path.join(ROOT, 'scripts', 'dist', name);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(`../${name}`);
  });

  it.each(SHIPPED)('prepare-host.sh стейджит %s (хост панели)', (name) => {
    expect(read('scripts/prepare-host.sh')).toContain(name);
  });

  it.each(SHIPPED)('bootstrap-server.sh стейджит %s (управляемый сервер)', (name) => {
    // Работать съёмщику там не с чем — но harden-host.sh общий для обоих путей
    // и безусловно пытается поставить эти файлы. Не завези их — и каждый
    // bootstrap печатал бы три ложных предупреждения.
    expect(read('scripts/bootstrap-server.sh')).toContain(name);
  });

  it('harden-host.sh ставит раннер, операторскую команду и юнит', () => {
    const harden = read('scripts/harden-host.sh');
    expect(harden).toContain('install_helper fd-screenshot-run');
    expect(harden).toContain('install_helper fd-screenshot-setup /usr/local/bin');
    expect(harden).toContain('"fd-screenshot@.service"');
  });

  it('fd-screenshot-setup НЕ появился в sudoers-наборе', () => {
    // Инвариант 1 карты docs/map/security.md: sudoers — это валидирующие
    // хелперы, которых зовёт панель. Этот ставит пакеты и качает 114 МБ; дать
    // панели право его звать значит дать ей право ставить на хост что угодно.
    // Панели хватает общего валидирующего fd-systemctl.
    const harden = read('scripts/harden-host.sh');
    const sudoers = harden.slice(harden.indexOf('SUDOERS_TMP="'), harden.indexOf('visudo -c -f'));
    expect(sudoers).not.toContain('fd-screenshot');
    expect(sudoers).toContain('/usr/local/lib/frostdeploy/fd-systemctl');
  });

  it('снос убирает браузер, юзера и операторскую команду В ОБОИХ режимах', () => {
    // PLT-F17/PLT-F20: «полностью удалён» перестаёт быть правдой из-за таких
    // хвостов, а осиротевший fd-*-аккаунт роняет следующую установку.
    const cli = read('scripts/dist/frostdeploy');
    const uninstall = cli.slice(cli.indexOf('cmd_uninstall()'), cli.indexOf('cmd="${1:-help}"'));
    const purgeAt = uninstall.indexOf('if [[ "${purge}" == "true" ]]; then\n    echo "Purging');
    expect(purgeAt).toBeGreaterThan(0);
    const bothModes = uninstall.slice(0, purgeAt);
    expect(bothModes).toContain('${SCREENSHOT_BROWSER_DIR:?}');
    expect(bothModes).toContain('userdel "${SCREENSHOT_USER}"');
    expect(bothModes).toContain('rm -f "${SCREENSHOT_SETUP_BIN}"');
    expect(cli).toContain('SCREENSHOT_BROWSER_DIR="/var/lib/frostdeploy/chrome"');
  });

  it('traverse-бит на /var/lib/frostdeploy самолечится на каждом update', () => {
    // install.sh при ПОВТОРНОЙ установке делает `install -d -m 750` по этому
    // пути и снимает o+x, после чего съёмщик не видит НИ ОДНОГО задания и
    // отвечает «нет задания» на каждое — без единой ошибки в логе панели.
    //
    // ЭТА ПРОВЕРКА САМА ДЕРЖАЛА ДЕФЕКТ. Она цитировала условие ДОСЛОВНО
    // (`if [[ -d /var/lib/frostdeploy/chrome ]]`), и когда живой прогон 0.14.0
    // показал, что признак выбран неверный, менять код пришлось ПРОТИВ
    // зелёного теста. Каталог `chrome/` существует только при СКАЧАННОМ
    // браузере (ветка Ubuntu); на Debian его ставит apt в `/usr/bin/chromium`,
    // и каталога нет вовсе — то есть на основном пути самолечение не
    // срабатывало никогда.
    //
    // Поэтому теперь проверяется НАМЕРЕНИЕ: бит чинится, когда на хосте есть
    // съёмщик, а признаком съёмщика служат его КАТАЛОГИ ОБМЕНА — они есть при
    // любом способе установки браузера. Цитировать форму условия нельзя: так
    // и появился этот комментарий.
    const prepare = read('scripts/prepare-host.sh');
    expect(prepare).toContain('chmod o+x /var/lib/frostdeploy');
    const guard = /if \[\[ -d ([^\]]+?) \]\]; then\n\s*chmod o\+x \/var\/lib\/frostdeploy/.exec(
      prepare,
    );
    expect(guard, 'самолечение traverse-бита должно стоять под условием').not.toBeNull();
    expect(
      guard![1],
      'условие обязано срабатывать и когда браузер поставлен из apt, а не скачан',
    ).toContain('/var/lib/frostdeploy/screenshots');
  });

  it('базовая линия безопасности НЕ снимает traverse-бит у съёмщика', () => {
    // Третий слой того же дефекта, и самый глубокий. Самолечение в
    // prepare-host.sh чинило бит и НЕ ПОМОГАЛО: prepare-host зовёт
    // harden-host ПОСЛЕ своего `chmod o+x`, а базовая линия форсила 750 на
    // каждый data-каталог и немедленно возвращала всё как было. Поймано живым
    // обновлением стенда 0.14.0 → 0.14.1 — в отчёте стояло «→ 750 (было 751)».
    //
    // Здесь проверяется НАМЕРЕНИЕ, а не форма: у каталога панели желаемый
    // режим обязан зависеть от наличия каталога съёмщика. Цитировать строку
    // нельзя — ровно на этом уже обожглись соседней проверкой выше.
    const harden = read('scripts/harden-host.sh');
    // Границы блока — ОТ метки `8a.` и до СЛЕДУЮЩЕГО за ней `ENV_FILES`:
    // первое вхождение имени переменной стоит в её объявлении, далеко выше,
    // и наивный indexOf давал пустой срез (поймано при написании теста).
    const from = harden.indexOf('8a.');
    const raw = harden.slice(from, harden.indexOf('ENV_FILES', from));
    expect(raw.length, 'блок прав data-каталогов не найден').toBeGreaterThan(200);
    // Комментарии ВЫРЕЗАЮТСЯ, и это не педантизм: первая редакция проверки
    // искала «751» во всём блоке — а число стоит в объяснении рядом, поэтому
    // тест оставался зелёным даже когда исключение убирали из кода. Проверено
    // мутацией: без вырезания комментариев подделка проходит.
    const block = raw.replace(/^\s*#.*$/gm, '');
    expect(block, 'исключение 751 должно быть завязано на каталог съёмщика').toMatch(/screenshots/);
    expect(block, 'без 751 съёмщик не доходит до заданий').toMatch(/751/);
    // И 750 обязан остаться значением ПО УМОЛЧАНИЮ: исключение — только для
    // хоста со съёмщиком, остальным лишних битов не достаётся.
    expect(block).toMatch(/750/);
  });

  it('браузер НЕ едет в тарболе (решение владельца 2026-09-04)', () => {
    // +150–280 МБ к каждому релизу ради необязательной картинки. Появление
    // chrome в vendor-цепочке — это не оптимизация, это отмена решения.
    expect(read('build/vendor-pins.sh')).not.toMatch(/chrom/i);
    expect(read('build/fetch-vendor.sh')).not.toMatch(/chrom/i);
  });
});

// ─── Поведенческая половина: настоящий раннер в песочнице ───────────────────

const BASH = 'bash';

function makeSandbox() {
  const sb = mkdtempSync(path.join(tmpdir(), 'fd-shot-test-'));
  const bin = path.join(sb, 'bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(path.join(sb, 'var/lib/frostdeploy/screenshots/in'), { recursive: true });
  mkdirSync(path.join(sb, 'var/lib/frostdeploy/screenshots/out'), { recursive: true });
  mkdirSync(path.join(sb, 'var/lib/frostdeploy/chrome'), { recursive: true });
  // Заглушки `timeout` здесь больше нет и быть не должно: раннер бюджетом
  // управляет сам (см. «Ждём КАДР, а не выхода браузера»), а прежняя заглушка
  // молча превращала потолок времени в ничто — на macOS она пропускала команду
  // насквозь, и зависший браузер держал тест до таймаута vitest.
  return { sb, bin };
}

/** Поддельный браузер: пишет свой argv в файл и рисует «кадр». */
function fakeBrowser(sb: string, body: string) {
  const p = path.join(sb, 'var/lib/frostdeploy/chrome/chrome-headless-shell');
  writeFileSync(p, body);
  chmodSync(p, 0o755);
  return p;
}

const RECORDING_BROWSER = (sb: string) =>
  `#!/bin/sh
printf '%s\\n' "$@" > '${sb}/argv.txt'
out=""
for a in "$@"; do case "$a" in --screenshot=*) out="\${a#--screenshot=}";; esac; done
[ -n "$out" ] && printf 'RIFF____WEBPDATA' > "$out"
exit 0
`;

/**
 * Расширение кадра — часть протокола: панель читает `out/<id>.<ext>` ровно по
 * этому имени. Смена формата 07.09.2026 (PNG → WebP, вес того же кадра
 * 231 802 → 24 746 байт) сработала только потому, что Chrome выбирает формат
 * ПО РАСШИРЕНИЮ пути в `--screenshot`. Значит расхождение bash и TypeScript
 * здесь — это молчаливая поломка превью: съёмщик пишет один файл, панель
 * ищет другой, и никто не падает.
 */
describe('формат кадра: расширение одинаково у скрипта и у панели', () => {
  const runnerSrc = readFileSync(path.join(ROOT, 'scripts/fd-screenshot-run'), 'utf8');

  it('SHOT_EXT в fd-screenshot-run равен SCREENSHOT_FILE_EXT', () => {
    const m = runnerSrc.match(/^SHOT_EXT="([a-z0-9]+)"$/m);
    expect(m, 'SHOT_EXT не найден в fd-screenshot-run').not.toBeNull();
    expect(m?.[1]).toBe(SCREENSHOT_FILE_EXT);
  });

  it('панель ищет кадр с тем же расширением, что пишет съёмщик', () => {
    const serviceSrc = readFileSync(
      path.join(ROOT, 'server/src/services/screenshot-service.ts'),
      'utf8',
    );
    // Путь собирается из константы, а не из литерала: замок падает, если
    // кто-то впишет расширение руками и разойдётся со скриптом.
    expect(serviceSrc).toMatch(/\$\{jobId\}\.\$\{SCREENSHOT_FILE_EXT\}/);
    expect(serviceSrc).not.toMatch(/\$\{jobId\}\.png/);
  });

  it('уборщик старых кадров знает и новый формат, и оставшийся с прошлых версий', () => {
    const cleanup = runnerSrc.match(/^find "\$\{OUT_DIR\}".*$/m)?.[0] ?? '';
    expect(cleanup).toContain("-name '*.webp'");
    expect(cleanup).toContain("-name '*.png'");
  });
});

function runRunner(sb: string, bin: string, jobId: string) {
  return spawnSync(BASH, [path.join(ROOT, 'scripts/fd-screenshot-run'), jobId], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FD_SCREENSHOT_SANDBOX: sb },
  });
}

/**
 * Задание в том виде, в каком его пишет панель (`buildJobFile`). Собирается
 * здесь ЛИТЕРАЛЬНО, а не импортом из server/: это тест ШВА, и обе стороны шва
 * он обязан описывать сам. Совпадение с TypeScript-шаблоном проверено выше
 * сверкой строк.
 */
interface Job {
  mode?: string;
  url?: string;
  host?: string;
  ip?: string;
  raw?: string;
}
function job(sb: string, id: string, j: Job) {
  const body =
    j.raw ??
    `mode=${j.mode ?? 'capture'}\nurl=${j.url ?? 'https://shop.example.com/'}\n` +
      `host=${j.host ?? 'shop.example.com'}\nip=${j.ip ?? '203.0.113.10'}\n`;
  writeFileSync(path.join(sb, 'var/lib/frostdeploy/screenshots/in', `${id}.job`), body);
}

const outFrame = (sb: string, id: string) =>
  path.join(sb, 'var/lib/frostdeploy/screenshots/out', `${id}.${SCREENSHOT_FILE_EXT}`);
const outErr = (sb: string, id: string) =>
  path.join(sb, 'var/lib/frostdeploy/screenshots/out', `${id}.err`);
const argvOf = (sb: string) => readFileSync(path.join(sb, 'argv.txt'), 'utf8').split('\n');

/** Обёртка: песочница + поддельный браузер + уборка. */
function withRunner(fn: (ctx: { sb: string; bin: string }) => void, browserBody?: string) {
  const { sb, bin } = makeSandbox();
  try {
    fakeBrowser(sb, browserBody ?? RECORDING_BROWSER(sb));
    fn({ sb, bin });
  } finally {
    rmSync(sb, { recursive: true, force: true });
  }
}

describe('fd-screenshot-run — съёмка', () => {
  it('снимает кадр и кладёт его туда, где панель его ждёт', () => {
    withRunner(({ sb, bin }) => {
      job(sb, 'ok1', {});
      const r = runRunner(sb, bin, 'ok1');
      expect(r.status, r.stderr).toBe(0);
      expect(readFileSync(outFrame(sb, 'ok1'), 'utf8')).toBe('RIFF____WEBPDATA');

      const argv = argvOf(sb);
      expect(argv).toContain('--window-size=1280,800');
      expect(argv).toContain(`--timeout=${SCREENSHOT_TIMEOUT_MS}`);
      // URL приходит ОДНИМ аргументом и после `--`: иначе строка из задания
      // могла бы дописать браузеру собственные флаги.
      expect(argv).toContain('https://shop.example.com/');
      expect(argv.indexOf('--')).toBeLessThan(argv.indexOf('https://shop.example.com/'));
      expect(argv).not.toContain('--no-sandbox');
    });
  });

  /**
   * ГЛАВНОЕ утверждение волны: раннер прибивает резолвинг к адресу, который
   * панель уже проверила. Без этой строки изолированный браузер ходит куда
   * угодно — на 127.0.0.1, в локальную сеть, на localtest.me.
   */
  it('передаёт браузеру пин: один хост, один адрес, один порт, всё прочее — NXDOMAIN', () => {
    withRunner(({ sb, bin }) => {
      job(sb, 'pin', {});
      expect(runRunner(sb, bin, 'pin').status).toBe(0);
      expect(argvOf(sb)).toContain(
        '--host-resolver-rules=MAP shop.example.com 203.0.113.10:443,MAP * ~NOTFOUND',
      );
    });
  });

  it('конкретный хост стоит ДО общего запрета', () => {
    // Chrome применяет первое подошедшее правило: перестановка запретила бы и
    // сам сайт, ради которого мы пришли, — и съёмка перестала бы работать
    // вообще, молча.
    withRunner(({ sb, bin }) => {
      job(sb, 'order', {});
      runRunner(sb, bin, 'order');
      const rules = argvOf(sb).find((a) => a.startsWith('--host-resolver-rules='))!;
      expect(rules.indexOf('MAP shop.example.com')).toBeLessThan(rules.indexOf('MAP * ~NOTFOUND'));
    });
  });

  it('IPv6 берётся в скобки — иначе двоеточия адреса съедают порт', () => {
    withRunner(({ sb, bin }) => {
      job(sb, 'v6', { host: 'v6.example.com', url: 'https://v6.example.com/', ip: '2001:db8::1' });
      expect(runRunner(sb, bin, 'v6').status).toBe(0);
      expect(argvOf(sb)).toContain(
        '--host-resolver-rules=MAP v6.example.com [2001:db8::1]:443,MAP * ~NOTFOUND',
      );
    });
  });

  it('не выдаёт вчерашний кадр за сегодняшний, когда съёмка провалилась', () => {
    // Браузер умеет выйти нулём, не создав файла. Верить коду возврата и
    // оставить старый PNG на месте значит показать владельцу превью сайта,
    // который уже полчаса как лежит.
    withRunner(({ sb, bin }) => {
      writeFileSync(outFrame(sb, 'stale'), 'ВЧЕРАШНИЙ');
      job(sb, 'stale', {});
      const r = runRunner(sb, bin, 'stale');
      expect(r.status).toBe(1);
      expect(existsSync(outFrame(sb, 'stale'))).toBe(false);
    }, '#!/bin/sh\nexit 0\n');
  });

  it('оставляет панели причину отказа рядом с несостоявшимся кадром', () => {
    // `systemctl start` отдаёт панели только «Job failed, see journalctl».
    // Без этого файла владелец видел бы «съёмка не удалась» без единого слова
    // о том, почему.
    withRunner(({ sb, bin }) => {
      job(sb, 'why', {});
      expect(runRunner(sb, bin, 'why').status).toBe(1);
      expect(readFileSync(outErr(sb, 'why'), 'utf8')).toContain('браузер не отдал кадр');
    }, '#!/bin/sh\nexit 0\n');
  });

  it('внятно отказывает, когда браузера нет вовсе', () => {
    const { sb, bin } = makeSandbox();
    try {
      job(sb, 'nobrowser', {});
      const r = runRunner(sb, bin, 'nobrowser');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('fd-screenshot-setup --install');
    } finally {
      rmSync(sb, { recursive: true, force: true });
    }
  });

  it('запуск от root запрещён структурно', () => {
    // Недоверенная половина не должна уметь работать привилегированно даже
    // «на попробовать руками»: иначе такая конфигурация становится рабочей.
    expect(RUNNER).toContain('[[ ${EUID} -ne 0 ]] || die');
  });
});

describe('fd-screenshot-run — канарейка', () => {
  it('ходит на слушатель панели с ТЕМ ЖЕ пином, что поедет в съёмку', () => {
    // Канарейка, запущенная с другими правилами, не доказывала бы ничего про
    // настоящую съёмку.
    withRunner(({ sb, bin }) => {
      job(sb, 'can1', { mode: 'canary', url: 'http://127.0.0.1:45123/fd-screenshot-canary' });
      const r = runRunner(sb, bin, 'can1');
      expect(r.status, r.stderr).toBe(0);
      const argv = argvOf(sb);
      expect(argv).toContain(
        '--host-resolver-rules=MAP shop.example.com 203.0.113.10:443,MAP * ~NOTFOUND',
      );
      expect(argv).toContain('http://127.0.0.1:45123/fd-screenshot-canary');
    });
  });

  it('кадр канарейки в out/ НЕ попадает — судит панель, и по своему сокету', () => {
    withRunner(({ sb, bin }) => {
      job(sb, 'can2', { mode: 'canary', url: 'http://127.0.0.1:45123/fd-screenshot-canary' });
      expect(runRunner(sb, bin, 'can2').status).toBe(0);
      expect(existsSync(outFrame(sb, 'can2'))).toBe(false);
    });
  });

  it('падение браузера на канарейке — отказ: недоказанный периметр не периметр', () => {
    // Иначе «до петли не достучались» было бы зелёным и на хосте, где браузер
    // вообще не стартует, то есть канарейка молча превратилась бы в заглушку.
    withRunner(({ sb, bin }) => {
      job(sb, 'can3', { mode: 'canary', url: 'http://127.0.0.1:45123/fd-screenshot-canary' });
      const r = runRunner(sb, bin, 'can3');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('периметр не доказан');
    }, '#!/bin/sh\nexit 127\n');
  });

  it.each([
    ['http://127.0.0.1:45123/', 'другой путь'],
    ['http://127.0.0.1:45123/fd-screenshot-canary?x=1', 'хвост в запросе'],
    ['http://10.0.0.5:45123/fd-screenshot-canary', 'не петля'],
    ['https://evil.example/fd-screenshot-canary', 'чужой хост'],
  ])('канареечное задание с url %j (%s) отвергнуто', (url) => {
    // Форма прибита целиком: иначе канареечный режим стал бы универсальным
    // «сходи куда-нибудь по http» мимо всех проверок режима capture.
    withRunner(({ sb, bin }) => {
      job(sb, 'canbad', { mode: 'canary', url });
      const r = runRunner(sb, bin, 'canbad');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('url канарейки');
      expect(existsSync(path.join(sb, 'argv.txt'))).toBe(false);
    });
  });
});

describe('fd-screenshot-run — разбор задания: всё, что не разрешено, запрещено', () => {
  it.each([
    ['../../etc/passwd', 'обход каталога'],
    ['a/b', 'слэш в идентификаторе'],
    ['ok.webp', 'точка открывает ..'],
    ['', 'пустой идентификатор'],
  ])('отказывает на идентификаторе %j (%s)', (id) => {
    withRunner(({ sb, bin }) => {
      const r = runRunner(sb, bin, id);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('недопустимый идентификатор');
    });
  });

  it.each([
    ['file:///etc/passwd', 'локальный файл'],
    ['data:text/html,<script>1</script>', 'произвольный HTML'],
    ['http://shop.example.com/', 'http вместо https'],
    ['https://evil.example/', 'хост съёмки не равен хосту пина'],
    ['https://shop.example.com.evil.tld/', 'суффикс к прибитому имени'],
    ['https://user@shop.example.com/', 'userinfo подменяет авторитет'],
    ['https://shop.example.com:8443/', 'другой порт'],
  ])('отказывает на url %j (%s)', (url) => {
    withRunner(({ sb, bin }) => {
      job(sb, 'badurl', { url });
      const r = runRunner(sb, bin, 'badurl');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('https://shop.example.com/');
      expect(existsSync(path.join(sb, 'argv.txt'))).toBe(false);
    });
  });

  it('пробел в url — отказ (иначе URL распадётся на аргументы браузера)', () => {
    withRunner(({ sb, bin }) => {
      job(sb, 'space', { url: 'https://shop.example.com/ --dump-dom' });
      const r = runRunner(sb, bin, 'space');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('пробел');
      expect(existsSync(path.join(sb, 'argv.txt'))).toBe(false);
    });
  });

  /**
   * Инъекция второго MAP-правила. Значения `host` и `ip` уезжают ВНУТРЬ
   * `--host-resolver-rules`, где запятая разделяет правила: с запятой в поле
   * можно было бы дописать своё правило и отменить `MAP * ~NOTFOUND`.
   */
  it.each([
    [{ host: 'shop.example.com 1.2.3.4,MAP *' }, 'запятая и пробел в host'],
    [{ host: 'shop.example.com,MAP' }, 'запятая в host'],
    [{ host: '*' }, 'звёздочка вместо имени'],
    [{ host: '../etc' }, 'обход каталога в host'],
    [{ ip: '203.0.113.10:443,MAP * 6.6.6.6' }, 'второе правило через ip'],
    [{ ip: '203.0.113.10 x' }, 'пробел в ip'],
    [{ ip: 'not-an-ip' }, 'вообще не адрес'],
  ])('отказывает на пине %j (%s)', (patch) => {
    withRunner(({ sb, bin }) => {
      job(sb, 'inject', patch as Job);
      const r = runRunner(sb, bin, 'inject');
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/недопустим(ый хост|ый адрес)/);
      expect(existsSync(path.join(sb, 'argv.txt'))).toBe(false);
    });
  });

  it.each([
    ['mode=capture\nurl=https://shop.example.com/\nhost=shop.example.com\n', 'нет ip'],
    ['url=https://shop.example.com/\nhost=shop.example.com\nip=203.0.113.10\n', 'нет mode'],
  ])('отказывает на неполном задании (%s)', (raw) => {
    withRunner(({ sb, bin }) => {
      job(sb, 'partial', { raw });
      const r = runRunner(sb, bin, 'partial');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('обязательных ключей');
    });
  });

  it('неизвестный ключ — отказ, а не «пропустим незнакомое»', () => {
    withRunner(({ sb, bin }) => {
      job(sb, 'extra', {
        raw:
          'mode=capture\nurl=https://shop.example.com/\nhost=shop.example.com\n' +
          'ip=203.0.113.10\nflags=--no-sandbox\n',
      });
      const r = runRunner(sb, bin, 'extra');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('неизвестный ключ');
    });
  });

  it('повтор ключа — отказ, а не «выигрывает последний»', () => {
    // «Выигрывает последний» — это способ протащить второе значение мимо
    // проверки первого.
    withRunner(({ sb, bin }) => {
      job(sb, 'dup', {
        raw:
          'mode=capture\nurl=https://shop.example.com/\nhost=shop.example.com\n' +
          'ip=203.0.113.10\nip=127.0.0.1\n',
      });
      const r = runRunner(sb, bin, 'dup');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('повторяется');
    });
  });

  it('неизвестный режим — отказ', () => {
    withRunner(({ sb, bin }) => {
      job(sb, 'mode', { mode: 'dump' });
      const r = runRunner(sb, bin, 'mode');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('неизвестный режим');
    });
  });

  it('гигантское «задание» не читается в переменные', () => {
    withRunner(({ sb, bin }) => {
      job(sb, 'huge', { raw: 'mode=capture\nurl=' + 'x'.repeat(9000) + '\n' });
      const r = runRunner(sb, bin, 'huge');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('не задание');
    });
  });
});

// ─── Определение дистрибутива: обе ветки по отдельности ─────────────────────

function detectDistro(osRelease: string) {
  const sb = mkdtempSync(path.join(tmpdir(), 'fd-osrel-'));
  try {
    const f = path.join(sb, 'os-release');
    writeFileSync(f, osRelease);
    return spawnSync(
      BASH,
      ['-c', `. "${path.join(ROOT, 'scripts/fd-screenshot-setup')}"; detect_distro`],
      {
        encoding: 'utf8',
        env: { ...process.env, FD_SCREENSHOT_LIB: '1', FD_OS_RELEASE: f },
      },
    );
  } finally {
    rmSync(sb, { recursive: true, force: true });
  }
}

describe('fd-screenshot-setup — дистрибутив спрашивается, а не угадывается', () => {
  it('Debian 12 → путь через apt (настоящий .deb)', () => {
    const r = detectDistro('ID=debian\nVERSION_ID="12"\n');
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('debian');
  });

  it('Ubuntu 22.04 и 24.04 → путь через скачивание (apt отдал бы snap)', () => {
    for (const v of ['22.04', '24.04']) {
      const r = detectDistro(`ID=ubuntu\nVERSION_ID="${v}"\n`);
      expect(r.status, `ubuntu ${v}`).toBe(0);
      expect(r.stdout.trim()).toBe('ubuntu');
    }
  });

  it.each([
    ['ID=debian\nVERSION_ID="11"\n', 'Debian 11'],
    ['ID=ubuntu\nVERSION_ID="20.04"\n', 'Ubuntu 20.04'],
    ['ID=alpine\nVERSION_ID="3.19"\n', 'Alpine'],
    ['ID=arch\nBUILD_ID=rolling\n', 'Arch'],
  ])('отказывается внятно на %j (%s)', (osRelease) => {
    const r = detectDistro(osRelease);
    expect(r.status).toBe(1);
    // Отказ обязан назвать, что нужно, и куда идти дальше — иначе владелец
    // пойдёт ставить chromium руками и получит snap.
    expect(r.stderr).toMatch(/12 \(bookworm\)|22\.04|Debian 12\+/);
  });

  it('Ubuntu идёт мимо apt-пакета chromium (он тянет snap)', () => {
    // Проверяется именно ветка: `chromium` в SETUP встречается и в
    // debian-ветке, поэтому смотрим, что в ubuntu-ветке зовётся download.
    // Слайс берётся ИЗ cmd_install, а не из detect_distro: `ubuntu)` там тоже
    // есть, и первый indexOf попадал бы не туда.
    const installFn = SETUP.slice(SETUP.indexOf('cmd_install() {'));
    const ubuntuBranch = installFn.slice(
      installFn.indexOf('    ubuntu)'),
      installFn.indexOf('  esac'),
    );
    expect(ubuntuBranch).toContain('download_browser');
    expect(ubuntuBranch).not.toMatch(/apt_get install -y --no-install-recommends chromium/);
  });
});
