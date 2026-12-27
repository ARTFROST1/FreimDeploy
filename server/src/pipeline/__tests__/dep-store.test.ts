/**
 * Хранилище зависимостей проверяется настоящим шеллом и настоящим локальным
 * executor'ом, а не сравнением строк: ценность модуля — в семантике
 * `mv`/`ln -sfn`/`.fd-complete`/LRU и в том, что панель действительно знает
 * путь слота ДО сборки (resolveDepSlot), а после сборки — умеет вернуть его
 * себе (finishDepSlot). Команда установки подменяется на «создай каталог с
 * файлом» — это делает тест быстрым и оффлайновым, а всё остальное в скрипте
 * остаётся настоящим.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  readFileSync,
  chmodSync,
} from 'node:fs';
import { lstatSync, readlinkSync, readdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalExecutor } from '../../lib/executor/local.js';
import {
  depInstallScript,
  depStoreRoot,
  resolveDepSlot,
  finishDepSlot,
  depStoreEnabled,
  DEP_STORE_KEEP,
  DEP_REUSE_PURGE,
  type DepSlot,
} from '../dep-store.js';

let dir: string;
let appDir: string;
let sharedCache: string;
let storeRoot: string;
const executor = new LocalExecutor();

/** «Установка», которая ведёт себя как npm ci: создаёт node_modules заново. */
const fakeInstall = (marker: string) =>
  `mkdir -p node_modules/pkg && echo ${marker} > node_modules/pkg/id && echo installing`;

function run(script: string): string {
  return execFileSync('sh', ['-c', script], { cwd: appDir, encoding: 'utf8' });
}

function writeLock(content: string): void {
  writeFileSync(join(appDir, 'package-lock.json'), content);
}

async function resolve(installCmd: string, lockFile: string | null = 'package-lock.json') {
  return resolveDepSlot(executor, {
    sharedCache,
    serviceName: 'site',
    appDir,
    kind: 'node',
    installCmd,
    lockFile,
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fd-depstore-'));
  appDir = join(dir, 'app');
  sharedCache = join(dir, 'shared', '.cache');
  storeRoot = depStoreRoot(sharedCache, 'site');
  mkdirSync(appDir, { recursive: true });
  writeLock('{"v":1}');
});

afterEach(() => {
  delete process.env.FD_DEP_STORE;
  rmSync(dir, { recursive: true, force: true });
});

describe('depInstallScript (node)', () => {
  it('промах: установка выполняется, node_modules — симлинк в слот, .fd-complete на месте', async () => {
    const slot = await resolve(fakeInstall('first'));
    expect(slot).not.toBeNull();

    const out = run(depInstallScript(slot, { installCmd: fakeInstall('first'), kind: 'node' }));

    expect(out).toContain('installing');
    expect(out).toContain('cached for reuse');
    // В релизе — симлинк, а не каталог: именно поэтому chown -R по релизу
    // больше не обходит десятки тысяч файлов.
    expect(lstatSync(join(appDir, 'node_modules')).isSymbolicLink()).toBe(true);
    const target = readlinkSync(join(appDir, 'node_modules'));
    expect(target).toBe(join(slot!.path, 'node_modules'));
    expect(readFileSync(join(target, 'pkg', 'id'), 'utf8').trim()).toBe('first');
    expect(existsSync(join(slot!.path, '.fd-complete'))).toBe(true);
  });

  it('попадание: установка не выполняется, симлинк на прежний слот, в логе reused from cache', async () => {
    const first = await resolve(fakeInstall('first'));
    run(depInstallScript(first, { installCmd: fakeInstall('first'), kind: 'node' }));
    rmSync(join(appDir, 'node_modules'), { force: true });

    const second = await resolve(fakeInstall('first'));
    expect(second!.hit).toBe(true);
    expect(second!.path).toBe(first!.path);

    const out = run(depInstallScript(second, { installCmd: fakeInstall('first'), kind: 'node' }));

    expect(out).not.toContain('installing');
    expect(out).toContain('reused from cache');
    const target = readlinkSync(join(appDir, 'node_modules'));
    expect(readFileSync(join(target, 'pkg', 'id'), 'utf8').trim()).toBe('first');
  });

  it('попадание удаляет .astro/data-store.json и не трогает .astro/assets', async () => {
    expect(DEP_REUSE_PURGE).toContain('.astro/data-store.json');
    const first = await resolve(fakeInstall('first'));
    run(depInstallScript(first, { installCmd: fakeInstall('first'), kind: 'node' }));
    const slotDeps = join(first!.path, 'node_modules');
    mkdirSync(join(slotDeps, '.astro'), { recursive: true });
    writeFileSync(join(slotDeps, '.astro', 'data-store.json'), '{"stale":true}');
    mkdirSync(join(slotDeps, '.astro', 'assets'), { recursive: true });
    writeFileSync(join(slotDeps, '.astro', 'assets', 'img.webp'), 'binary');
    rmSync(join(appDir, 'node_modules'), { force: true });

    const second = await resolve(fakeInstall('first'));
    expect(second!.hit).toBe(true);
    run(depInstallScript(second, { installCmd: fakeInstall('first'), kind: 'node' }));

    expect(existsSync(join(slotDeps, '.astro', 'data-store.json'))).toBe(false);
    expect(existsSync(join(slotDeps, '.astro', 'assets', 'img.webp'))).toBe(true);
  });

  it('упавшая установка валит скрипт — кэш не превращает отказ в успех', async () => {
    const slot = await resolve('echo boom >&2; exit 7');
    expect(() =>
      run(depInstallScript(slot, { installCmd: 'echo boom >&2; exit 7', kind: 'node' })),
    ).toThrow();
  });

  it('установка без зависимостей (каталог не создан) не ломает шаг, слот не создаётся', async () => {
    const slot = await resolve('echo nothing to install');

    const out = run(
      depInstallScript(slot, { installCmd: 'echo nothing to install', kind: 'node' }),
    );

    expect(out).toContain('nothing to install');
    expect(out).not.toContain('cached for reuse');
    expect(existsSync(join(appDir, 'node_modules'))).toBe(false);
    // Слот "выделен" панелью (каталог root создан), но сам каталог ключа —
    // содержимое слота — установка не наполнила, значит его как будто нет.
    expect(existsSync(join(slot!.path, '.fd-complete'))).toBe(false);
  });

  it('недоступное хранилище — resolveDepSlot возвращает null, зависимости остаются в релизе', async () => {
    // Каталог на месте корня слотов, куда нельзя писать (это файл, не каталог).
    mkdirSync(join(sharedCache, 'deps'), { recursive: true });
    writeFileSync(join(sharedCache, 'deps', 'site'), 'not a directory');

    const slot = await resolve(fakeInstall('first'));
    expect(slot).toBeNull();

    const out = run(depInstallScript(slot, { installCmd: fakeInstall('first'), kind: 'node' }));

    expect(out).toContain('installing');
    expect(lstatSync(join(appDir, 'node_modules')).isDirectory()).toBe(true);
    expect(readFileSync(join(appDir, 'node_modules', 'pkg', 'id'), 'utf8').trim()).toBe('first');
  });
});

describe('depInstallScript (python)', () => {
  it('промах: venv создаётся внутри слота (путь слота подставлен в команду), .venv в релизе — симлинк', async () => {
    const installCmd = 'python3 -m venv .venv && .venv/bin/pip install -r requirements.txt';
    const slot = await resolveDepSlot(executor, {
      sharedCache,
      serviceName: 'site',
      appDir,
      kind: 'python',
      installCmd,
      lockFile: 'package-lock.json',
    });
    expect(slot).not.toBeNull();

    const script = depInstallScript(slot, {
      installCmd,
      kind: 'python',
      venvInstallCmd: (venv: string) => `mkdir -p ${venv}/bin && echo ${venv} > ${venv}/bin/marker`,
    });
    const out = run(script);

    expect(out).toContain('cached for reuse');
    const venv = join(appDir, '.venv');
    expect(lstatSync(venv).isSymbolicLink()).toBe(true);
    const target = readlinkSync(venv);
    expect(target).toBe(join(slot!.path, '.venv'));
    // В маркере — путь слота, а не путь релиза: venv строится на месте, а не
    // переезжает после установки (в bin/*, pyvenv.cfg — абсолютные пути).
    expect(readFileSync(join(venv, 'bin', 'marker'), 'utf8').trim()).toBe(target);
  });
});

describe('depInstallScript без слота', () => {
  it('slot === null → возвращается исходная команда байт в байт', () => {
    expect(depInstallScript(null, { installCmd: 'npm install', kind: 'node' })).toBe('npm install');
  });

  it('FD_DEP_STORE=0 даёт slot === null в resolveDepSlot', async () => {
    process.env.FD_DEP_STORE = '0';
    expect(depStoreEnabled()).toBe(false);
    const slot = await resolve('npm ci');
    expect(slot).toBeNull();
  });
});

describe('resolveDepSlot: ключ', () => {
  it('один и тот же lock-файл и команда дают тот же ключ', async () => {
    const a = await resolve('npm ci');
    const b = await resolve('npm ci');
    expect(a!.key).toBe(b!.key);
    expect(a!.path).toBe(b!.path);
  });

  it('изменившийся lock-файл даёт другой ключ', async () => {
    const a = await resolve('npm ci');
    writeLock('{"v":2}');
    const b = await resolve('npm ci');
    expect(a!.key).not.toBe(b!.key);
  });

  it('изменившаяся команда установки даёт другой ключ при том же lock-файле', async () => {
    const a = await resolve('npm ci');
    const b = await resolve('npm ci --omit=dev');
    expect(a!.key).not.toBe(b!.key);
  });

  it('lock-файл со ссылками на локальные пакеты (link: true) даёт null', async () => {
    writeLock('{"pkg": {"link": true}}');
    const slot = await resolve('npm ci');
    expect(slot).toBeNull();
  });

  it('lockFile === null даёт null', async () => {
    const slot = await resolve('npm ci', null);
    expect(slot).toBeNull();
  });
});

describe('finishDepSlot', () => {
  /** Смоделировать деплой: узнать слот через resolveDepSlot, «поставить»
   *  зависимости (если промах), сдать слот через finishDepSlot. */
  async function deploy(
    version: number,
    opts: {
      reclaim?: ((p: string) => Promise<void>) | null;
      keep?: number;
      onLog?: (l: string) => void;
    },
  ): Promise<DepSlot> {
    // Каждый релиз — чистый каталог без node_modules (rsync их исключает).
    rmSync(join(appDir, 'node_modules'), { force: true, recursive: true });
    writeLock(`{"v":${version}}`);
    const slot = await resolve(fakeInstall('x'));
    if (!slot) throw new Error('expected a slot');
    if (!slot.hit) {
      run(depInstallScript(slot, { installCmd: fakeInstall('x'), kind: 'node' }));
    }
    await finishDepSlot(executor, slot, {
      reclaim: opts.reclaim ?? null,
      onLog: opts.onLog ?? (() => {}),
      keep: opts.keep,
    });
    return slot;
  }

  function age(slot: string, minutes: number): void {
    const t = new Date(Date.now() - minutes * 60_000);
    utimesSync(slot, t, t);
  }

  it('вызывает reclaim с путём слота', async () => {
    const calls: string[] = [];
    const slot = await deploy(1, { reclaim: async (p) => void calls.push(p) });
    expect(calls).toEqual([slot.path]);
  });

  it('отказ reclaim пишет предупреждение и НЕ делает touch/уборку', async () => {
    const logs: string[] = [];
    await deploy(1, {
      reclaim: async () => {
        throw new Error('root helper unreachable');
      },
      onLog: (l) => logs.push(l),
    });
    expect(
      logs.some((l) => l.includes('⚠ Could not return the dependency cache to the panel')),
    ).toBe(true);
    expect(logs.some((l) => l.includes('root helper unreachable'))).toBe(true);
    // Слот всё равно есть на диске (установка его создала), но панель не
    // владеет им — проверяем только что уборка не запускалась (нет второго
    // слота, который стоило бы вытеснить, поэтому единственная проверка —
    // отсутствие Pruning-строк).
    expect(logs.some((l) => l.includes('Pruning'))).toBe(false);
  });

  it('уборка оставляет keep слотов и никогда не удаляет текущий', async () => {
    const slots = [] as DepSlot[];
    for (const [i, minutes] of [3, 2, 1].entries()) {
      const slot = await deploy(i + 1, { keep: 2 });
      age(slot.path, minutes);
      slots.push(slot);
    }
    // Четвёртый ключ вытесняет самый старый.
    const current = await deploy(4, { keep: 2 });

    expect(existsSync(slots[0]!.path)).toBe(false);
    expect(existsSync(current.path)).toBe(true);
    expect(readdirSync(storeRoot)).toHaveLength(2);
    // Запас поверх KEEP_RELEASES (5): слоты и релизы считаются не одинаково —
    // упавший деплой оставляет слот, не оставив релиза.
    expect(DEP_STORE_KEEP).toBe(8);
  });

  // Осиротевший `<key>.tmp` (сборщика убили между `mkdir .tmp` и `mv`) — не
  // слот: в нём нет .fd-complete, на него не смотрит ни один релиз. Считать его
  // слотом опасно: он занимал бы место в окне keep и вытеснял бы слот ЖИВОГО
  // релиза, а откат упёрся бы в битый симлинк.
  it('осиротевший .tmp не считается слотом, не вытесняет живой и подчищается', async () => {
    const live = await deploy(1, { keep: 2 });
    // Мусор свежее живого слота — при наивном подсчёте он занял бы всё окно.
    mkdirSync(join(storeRoot, 'deadbeefdeadbeef.tmp', 'node_modules'), { recursive: true });
    age(live.path, 5);

    const current = await deploy(2, { keep: 2 });

    expect(existsSync(current.path)).toBe(true);
    expect(existsSync(live.path)).toBe(true);
    expect(readdirSync(storeRoot).sort()).toEqual([current.key, live.key].sort());
  });

  // «Слота нет» и «панель не может в него заглянуть» — разные вещи. Второе
  // означает, что возврат владения не состоялся и сайт получит нечитаемые
  // зависимости; молчать здесь — ровно то, из-за чего баг 13.08.2026 прошёл
  // незамеченным.
  it('недоступный слот даёт предупреждение, а не тишину', async () => {
    const logs: string[] = [];
    const slot = await deploy(1, {});
    // Корень слотов закрыт: для панели слот неотличим от несуществующего.
    chmodSync(storeRoot, 0o000);
    try {
      await finishDepSlot(executor, slot, { reclaim: null, onLog: (l) => logs.push(l) });
    } finally {
      chmodSync(storeRoot, 0o755);
    }
    expect(logs.some((l) => l.includes('is not reachable by the panel'))).toBe(true);
  });

  it('уборка никогда не удаляет текущий слот, даже если он оказался бы в списке на удаление', async () => {
    // keep: 0 — «оставить ноль слотов» вычёркивает из списка на удаление ВСЕ
    // каталоги, включая тот, на который только что сослался релиз, если бы не
    // явное исключение текущего пути (см. комментарий в finishDepSlot про
    // одну и ту же секунду mtime).
    const other = await deploy(1, { keep: 0 });
    const current = await deploy(2, { keep: 0 });

    expect(existsSync(other.path)).toBe(false);
    expect(existsSync(current.path)).toBe(true);
    expect(readdirSync(storeRoot)).toEqual([current.key]);
  });

  it('touch продлевает жизнь слоту при попадании: считается использование, а не создание', async () => {
    const oldSlot = await deploy(1, { keep: 2 });
    age(oldSlot.path, 10);
    const midSlot = await deploy(2, { keep: 2 });
    age(midSlot.path, 5);

    // Возврат к первому lock-файлу: установка не выполняется (попадание), но
    // touch обязан обновить отметку использования.
    const reused = await deploy(1, { keep: 2 });
    expect(reused.path).toBe(oldSlot.path);
    age(midSlot.path, 5);

    // Третий ключ вытесняет ровно один слот — и это НЕ тот, к которому только
    // что вернулись. Иначе откат на предыдущий релиз получил бы битый симлинк.
    await deploy(3, { keep: 2 });

    expect(existsSync(oldSlot.path)).toBe(true);
    expect(existsSync(midSlot.path)).toBe(false);
  });

  it('промах, где установка ничего не создала — тихий выход, без ошибок', async () => {
    writeLock('{"v":99}');
    const slot = await resolve('echo nothing to install');
    expect(slot).not.toBeNull();
    // Установка не запускалась — каталога слота нет вовсе.
    await expect(
      finishDepSlot(executor, slot!, { reclaim: null, onLog: () => {} }),
    ).resolves.toBeUndefined();
    expect(existsSync(slot!.path)).toBe(false);
  });
});
