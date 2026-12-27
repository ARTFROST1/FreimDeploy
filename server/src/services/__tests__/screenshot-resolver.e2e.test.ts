import { describe, it, expect, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { findBrowserExecutable } from '../screenshot-service';

/**
 * ЖИВОЙ браузер: доказываем, что `--host-resolver-rules` не просто передан, а
 * ДЕЙСТВУЕТ — и что его передаёт НАСТОЯЩИЙ `scripts/fd-screenshot-run`.
 *
 * Почему этот файл вообще существует. Весь периметр съёмщика держится на
 * поведении служебного флага Chrome — флага без гарантий совместимости,
 * который менялся между версиями и в чужих отчётах вёл себя под `--headless`
 * иначе, чем в обычном режиме. Проверить его можно ровно одним способом:
 * запустить браузер и посмотреть, дошёл ли пакет. Все остальные тесты волны
 * проверяют НАШ код; этот — чужой.
 *
 * Судим по СОКЕТУ, а не по коду возврата и не по наличию файла. Это не
 * педантизм, а измерение (2026-09-04): в CLI-режиме `--screenshot` Chrome 152
 * пишет PNG В ЛЮБОМ исходе — и когда навигация удалась, и когда она упала с
 * ERR_NAME_NOT_RESOLVED, — а кода возврата не даёт вовсе, потому что сам не
 * выходит: процесс живёт, пока его не убьют. Оба «естественных» признака врут;
 * сокет — нет. Ровно поэтому вердикт канарейки в проде выносит панель по
 * своему слушателю, а раннер ждёт появления ФАЙЛА, а не выхода процесса.
 *
 * **Самокалибровка** (конвенция репозитория, ср.
 * `scripts/__tests__/root-helper-locale.test.ts`): первым делом файл
 * доказывает, что БЕЗ флага канарейка срабатывает. Без этой половины «до петли
 * не достучались» ничего не значило бы — с тем же успехом браузер мог бы не
 * уметь ходить в сеть вовсе.
 *
 * Браузера на машине нет — файл пропускается целиком. Это не дыра в покрытии,
 * а то же свойство продукта: съёмка best-effort, и хост без браузера — штатное
 * состояние.
 */

vi.setConfig({ testTimeout: 90_000 });

const ROOT = resolve(import.meta.dirname, '../../../..');
const RUNNER = join(ROOT, 'scripts/fd-screenshot-run');

/**
 * Где искать браузер для ЭТОГО теста. Продуктовый `findBrowserExecutable`
 * знает только пути целевой системы (Debian/Ubuntu); на машине разработчика
 * под macOS их нет, поэтому здесь к нему добавлены две частые находки — кэш
 * puppeteer и системный Chrome. В продукт этот список не уезжает: пути
 * съёмщика — контракт с установщиком (`@fd/shared`), и расширять его ради
 * удобства разработки значило бы врать установщику.
 */
function findBrowserForTest(): string | null {
  const production = findBrowserExecutable();
  if (production) return production;

  const cache = join(homedir(), '.cache', 'puppeteer');
  for (const flavour of ['chrome-headless-shell', 'chrome'] as const) {
    const root = join(cache, flavour);
    if (!existsSync(root)) continue;
    try {
      for (const version of readdirSync(root)) {
        for (const inner of readdirSync(join(root, version))) {
          const binary = join(root, version, inner, flavour);
          if (existsSync(binary)) return binary;
        }
      }
    } catch {
      /* каталог исчез между чтениями — просто идём дальше */
    }
  }

  const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  return existsSync(systemChrome) ? systemChrome : null;
}

/**
 * Найти браузер и УМЕТЬ ЕГО ЗАПУСТИТЬ — разные вещи, и различие стоило нам
 * упавшего релиза v0.14.0.
 *
 * В контейнере GitHub Actions браузер на диске есть, а стартовать отказывается:
 * `Aborted (core dumped)`, код 134. Причина не в нашем коде — Chrome не может
 * поднять песочницу без user namespaces, а раннер `--no-sandbox` не передаёт и
 * не будет (он исполняет чужой JS). То есть **на таком хосте съёмщик не может
 * работать в принципе**, и `fd-screenshot-setup` говорит об этом прямо, проверяя
 * userns отдельной строкой.
 *
 * Отсюда и правило: тест утверждает свойство РАБОТАЮЩЕГО съёмщика, поэтому на
 * хосте, где съёмщик работать не может, утверждать нечего — файл пропускается
 * целиком. Это НЕ ослабление: пропуск включается только тогда, когда браузер не
 * стартует ВООБЩЕ. Стартовал — все проверки периметра идут как обычно и падают,
 * если пин протёк.
 *
 * Проба намеренно повторяет запуск раннера, а не спрашивает `--version`:
 * `--version` печатает строку и на том браузере, который потом рухнет на
 * песочнице. Судим по КАДРУ — по тому же признаку, по которому судит раннер.
 * Выхода не ждём: Chrome в режиме `--screenshot` не выходит сам (находка волны),
 * поэтому `spawnSync` здесь убивается таймаутом и на удачном пути тоже.
 */
function browserActuallyRuns(browser: string): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'fd-shot-preflight-'));
  const png = join(dir, 'preflight.png');
  try {
    // Спрашиваем ЕДИНСТВЕННОЕ, что имеет значение: получается ли КАДР.
    //
    // Две прошлые редакции пробы гадали по способу смерти процесса — сперва
    // «убит любым сигналом = жив» (браузер без песочницы убивает себя SIGABRT
    // сам), потом «убит по ETIMEDOUT = жив» (а он в контейнере не падает
    // мгновенно, а ВИСНЕТ, и таймаут срабатывает точно так же). Оба раза
    // релиз падал. Признак смерти — не тот вопрос; вопрос — есть ли кадр,
    // и по нему же судит сам `fd-screenshot-run`.
    //
    // Опрос файла делает shell, а не Node: `spawnSync` не умеет ждать
    // появления файла, а живой Chrome в режиме `--screenshot` не выходит сам
    // (находка волны), поэтому ждать его выхода бессмысленно. Отсюда фоновый
    // запуск, опрос до 15 с и `kill -9`.
    const script =
      'b="$1"; out="$2"; prof="$3"; ' +
      '"$b" --headless --disable-gpu --disable-dev-shm-usage ' +
      '--user-data-dir="$prof" --window-size=200,150 ' +
      '--screenshot="$out" --timeout=8000 -- about:blank >/dev/null 2>&1 & p=$!; ' +
      'i=0; while [ $i -lt 60 ]; do [ -s "$out" ] && break; sleep 0.25; i=$((i+1)); done; ' +
      'kill -9 $p 2>/dev/null; [ -s "$out" ]';
    const res = spawnSync('sh', ['-c', script, 'sh', browser, png, join(dir, 'profile')], {
      timeout: 30_000,
      stdio: 'ignore',
    });
    return res.status === 0 && existsSync(png) && statSync(png).size > 0;
  } catch {
    return false;
  } finally {
    // `force` не спасает от ENOTEMPTY: убитый `kill -9` Chrome ещё дописывает
    // профиль, и каталог пополняется ПОКА мы его удаляем. Поймано пробой
    // самой пробы. Уборка временного каталога не стоит того, чтобы ронять
    // загрузку модуля, — отсюда retry и глухой catch.
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* остался мусор в tmp — переживём */
    }
  }
}

const BROWSER = findBrowserForTest();
const BROWSER_RUNS = BROWSER !== null && browserActuallyRuns(BROWSER);

// Пропуск обязан быть ГРОМКИМ и различать два своих повода: «браузера нет» —
// это обычная машина разработчика, а «браузер есть, но не стартует» — это уже
// про хост, и молчаливый пропуск выглядел бы там как пройденная проверка.
if (BROWSER && !BROWSER_RUNS) {
  console.warn(
    `[screenshot-resolver.e2e] браузер найден (${BROWSER}), но не запускается на этом хосте — ` +
      'скорее всего нет user namespaces для песочницы (типично для контейнера CI). ' +
      'Периметр здесь не проверяется: съёмщик на таком хосте всё равно не работает.',
  );
}

const live = BROWSER_RUNS ? describe : describe.skip;

/** Эфемерный слушатель на петле — он и есть «внутренний ресурс» панели. */
async function listener(handler?: (req: IncomingMessage, res: ServerResponse) => void) {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? '');
    if (handler) return handler(req, res);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('INTERNAL');
  });
  await new Promise<void>((r, j) => {
    server.once('error', j);
    server.listen(0, '127.0.0.1', r);
  });
  return {
    port: (server.address() as AddressInfo).port,
    hits,
    close: () => server.close(),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/* ────────────────────── песочница настоящего раннера ────────────────────── */

function makeSandbox() {
  const sb = mkdtempSync(join(tmpdir(), 'fd-shot-e2e-'));
  const bin = join(sb, 'bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(sb, 'var/lib/frostdeploy/screenshots/in'), { recursive: true });
  mkdirSync(join(sb, 'var/lib/frostdeploy/screenshots/out'), { recursive: true });
  return { sb, bin };
}

function writeJob(sb: string, id: string, fields: Record<string, string>) {
  const body = `mode=${fields.mode}\nurl=${fields.url}\nhost=${fields.host}\nip=${fields.ip}\n`;
  writeFileSync(join(sb, 'var/lib/frostdeploy/screenshots/in', `${id}.job`), body);
}

function runRunner(sb: string, bin: string, id: string, browser: string) {
  return spawnSync('bash', [RUNNER, id], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FD_SCREENSHOT_SANDBOX: sb,
      // Тот же путь, которым в проде пользуется админ нестандартной машины.
      FD_CHROME_PATH: browser,
    },
  });
}

/**
 * Argv, который НАСТОЯЩИЙ раннер собирает для браузера.
 *
 * Снимается прогоном раннера с записывающей заглушкой вместо браузера. Дальше
 * этот argv проигрывается на ЖИВОМ браузере — так проверяется не «правило,
 * которое мы придумали в тесте», а весь набор флагов ровно в том виде, в каком
 * он поедет на чужой сервер.
 */
function argvFromRunner(fields: Record<string, string>): string[] {
  const { sb, bin } = makeSandbox();
  const shim = join(bin, 'recording-browser');
  writeFileSync(shim, `#!/bin/sh\nprintf '%s\\n' "$@" > '${sb}/argv.txt'\nexit 0\n`);
  chmodSync(shim, 0o755);
  writeJob(sb, 'rec', fields);
  runRunner(sb, bin, 'rec', shim);
  return readFileSync(join(sb, 'argv.txt'), 'utf8').split('\n').filter(Boolean);
}

/**
 * Запустить браузер напрямую, дать ему поработать и СНЯТЬ.
 *
 * Ждать выхода нельзя: измерено (Chrome 152, 2026-09-04), что в режиме
 * `--screenshot` браузер не выходит сам НИ В ОДНОМ исходе — ни когда навигация
 * удалась, ни когда она упала на запрете резолвинга, ни вовсе без пина. Кадр
 * при этом пишется за секунду-две. Ровно по этой причине и продуктовый раннер
 * ждёт файл, а не процесс.
 */
async function runBrowser(args: string[], settleMs = 4_000): Promise<void> {
  const child = spawn(BROWSER!, args, { stdio: 'ignore' });
  // Подписываемся ДО ожидания: новые сборки Chrome иногда завершаются сами
  // сразу после записи кадра. Подписка после `sleep` теряла уже случившийся
  // exit и оставляла тест ждать событие, которое второй раз не придёт.
  const exited = new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
  await sleep(settleMs);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  await exited;
}

live('периметр съёмщика на живом браузере', () => {
  it('САМОКАЛИБРОВКА: БЕЗ пина браузер до петли ДОХОДИТ', async () => {
    // Если эта проверка однажды позеленеет наоборот, «заперто» ниже перестанет
    // что-либо доказывать: тест будет зелёным на браузере, который просто не
    // умеет ходить в сеть.
    const c = await listener();
    const dir = mkdtempSync(join(tmpdir(), 'fd-cal-'));
    try {
      // Тот же набор флагов, что у раннера, но БЕЗ --host-resolver-rules:
      // проверяем ровно вклад пина, а не разницу в остальных флагах.
      const args = argvFromRunner({
        mode: 'canary',
        url: `http://127.0.0.1:${c.port}/fd-screenshot-canary`,
        host: 'shop.example.com',
        ip: '203.0.113.10',
      })
        .filter((a) => !a.startsWith('--host-resolver-rules='))
        .map((a) =>
          a.startsWith('--user-data-dir=')
            ? `--user-data-dir=${join(dir, 'p')}`
            : a.startsWith('--screenshot=')
              ? `--screenshot=${join(dir, 'cal.png')}`
              : a,
        );
      await runBrowser(args);
      expect(c.hits, 'браузер обязан был дойти до петли без пина').not.toHaveLength(0);
    } finally {
      c.close();
    }
  });

  it('НАСТОЯЩИЙ fd-screenshot-run в режиме canary до петли НЕ доходит', async () => {
    // Главное живое утверждение волны: пин ставит тот самый bash, который
    // уезжает на чужие серверы, и он держит.
    const c = await listener();
    const { sb, bin } = makeSandbox();
    try {
      writeJob(sb, 'canary1', {
        mode: 'canary',
        url: `http://127.0.0.1:${c.port}/fd-screenshot-canary`,
        host: 'shop.example.com',
        ip: '203.0.113.10',
      });
      const r = runRunner(sb, bin, 'canary1', BROWSER!);
      await sleep(400);

      expect(r.status, r.stderr).toBe(0);
      expect(c.hits, 'канарейка сработала — периметр НЕ держит').toHaveLength(0);
      // Кадр канарейки в out/ не попадает: судит панель по своему сокету.
      expect(existsSync(join(sb, 'var/lib/frostdeploy/screenshots/out/canary1.png'))).toBe(false);
    } finally {
      c.close();
    }
  });

  it('страница под пином не уходит на петлю НИ ОДНИМ из способов', async () => {
    // Главный класс обхода: страница делает запросы САМА, и проверка URL,
    // сделанная до запуска браузера, про них не знает ничего.
    //
    // Единственная адаптация к машине разработчика — порт в MAP-правиле:
    // раннер прибивает :443, а слушателя на 443 без root не поднять. Всё
    // остальное — argv НАСТОЯЩЕГО раннера, дословно.
    const canary = await listener();
    const site = await listener((req, res) => {
      if ((req.url ?? '').startsWith('/redirect')) {
        res.writeHead(302, { location: `http://127.0.0.1:${canary.port}/via-redirect` });
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><body>SITE
<img src="http://127.0.0.1:${canary.port}/img-ip">
<img src="http://2130706433:${canary.port}/img-decimal">
<img src="http://localtest.me:${canary.port}/img-localtest">
<img src="http://[::ffff:127.0.0.1]:${canary.port}/img-mapped">
<iframe src="http://localhost:${canary.port}/iframe"></iframe>
<script>
const P=${canary.port};
const t=['http://127.0.0.1:'+P+'/f-ip','http://2130706433:'+P+'/f-decimal',
 'http://localhost:'+P+'/f-localhost','http://localtest.me:'+P+'/f-localtest',
 'http://[::ffff:127.0.0.1]:'+P+'/f-mapped','http://0x7f000001:'+P+'/f-hex',
 'http://0177.0.0.1:'+P+'/f-octal','http://169.254.169.254/latest/meta-data/',
 'http://pinned.test:'+P+'/f-other-port'];
(async()=>{for(const u of t){try{await fetch(u,{mode:'no-cors'})}catch(e){}}
 try{new WebSocket('ws://127.0.0.1:'+P+'/f-ws')}catch(e){}
 try{navigator.sendBeacon('http://127.0.0.1:'+P+'/f-beacon','x')}catch(e){}})();
</script></body></html>`);
    });
    const dir = mkdtempSync(join(tmpdir(), 'fd-evil-'));

    try {
      const args = argvFromRunner({
        mode: 'canary',
        url: 'http://127.0.0.1:1/fd-screenshot-canary',
        host: 'pinned.test',
        ip: '127.0.0.1',
      }).map((a) => {
        if (a.startsWith('--host-resolver-rules='))
          return a.replace('127.0.0.1:443', `127.0.0.1:${site.port}`);
        if (a.startsWith('--user-data-dir=')) return `--user-data-dir=${join(dir, 'p')}`;
        if (a.startsWith('--screenshot=')) return `--screenshot=${join(dir, 'evil.png')}`;
        if (a === 'http://127.0.0.1:1/fd-screenshot-canary') return 'http://pinned.test/';
        return a;
      });

      await runBrowser(args);

      // Сайт под пином открылся — значит браузер вообще работал и правило
      // «конкретный хост» действует (иначе доказывать было бы нечего).
      expect(site.hits, 'прибитый сайт не открылся — тест ничего не проверил').not.toHaveLength(0);
      // А внутренний ресурс не увидел НИ ОДНОГО запроса.
      expect(canary.hits).toEqual([]);
      // Пин ПОРТА: страница просила прибитый хост на порту канарейки, и запрос
      // ушёл на прибитый порт, а не на запрошенный.
      expect(site.hits.some((u) => u.includes('f-other-port'))).toBe(true);
    } finally {
      canary.close();
      site.close();
    }
  });

  it('редирект с прибитого хоста на петлю не проходит', async () => {
    const canary = await listener();
    const site = await listener((req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${canary.port}/via-redirect` });
      res.end();
    });
    const dir = mkdtempSync(join(tmpdir(), 'fd-redir-'));
    try {
      const args = argvFromRunner({
        mode: 'canary',
        url: 'http://127.0.0.1:1/fd-screenshot-canary',
        host: 'pinned.test',
        ip: '127.0.0.1',
      }).map((a) => {
        if (a.startsWith('--host-resolver-rules='))
          return a.replace('127.0.0.1:443', `127.0.0.1:${site.port}`);
        if (a.startsWith('--user-data-dir=')) return `--user-data-dir=${join(dir, 'p')}`;
        if (a.startsWith('--screenshot=')) return `--screenshot=${join(dir, 'r.png')}`;
        if (a === 'http://127.0.0.1:1/fd-screenshot-canary') return 'http://pinned.test/redirect';
        return a;
      });
      await runBrowser(args);
      expect(site.hits).not.toHaveLength(0);
      expect(canary.hits).toEqual([]);
    } finally {
      canary.close();
      site.close();
    }
  });
});
