import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readdirSync, readFileSync } from 'node:fs';
import { isMainModule } from '../is-main-module.js';

/**
 * BKP-F9 (живой прогон 2026-08-16): `fd-snapshot.js`, запущенный по пути через
 * симлинк `/opt/frostdeploy/current`, выходил кодом 0 не сделав ничего —
 * сравнение `import.meta.url` с `argv[1]` не совпадало. Агент бэкапов видел
 * ноль, считал снимок панели снятым и клал в restic пустой каталог.
 *
 * Стенд ниже воспроизводит именно ту раскладку: releases/<версия>/tools/x.js
 * плюс симлинк current → releases/<версия>.
 */

let root: string;
let realFile: string;
let linkedFile: string;

beforeAll(() => {
  // realpathSync: на macOS /tmp сам симлинк на /private/tmp, и без этого
  // «настоящий» путь стенда уже отличался бы от заданного — тест проверял бы
  // не то, что нужно.
  root = realpathSync(mkdtempSync(join(tmpdir(), 'fd-mainmod-')));
  mkdirSync(join(root, 'releases', '1.0.0', 'tools'), { recursive: true });
  realFile = join(root, 'releases', '1.0.0', 'tools', 'x.js');
  writeFileSync(realFile, '// tool\n');
  symlinkSync(join(root, 'releases', '1.0.0'), join(root, 'current'));
  linkedFile = join(root, 'current', 'tools', 'x.js');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('isMainModule', () => {
  it('да — прямой запуск по настоящему пути', () => {
    expect(isMainModule(pathToFileURL(realFile).href, realFile)).toBe(true);
  });

  it('да — запуск через симлинк релиза (ровно случай BKP-F9)', () => {
    expect(isMainModule(pathToFileURL(realFile).href, linkedFile)).toBe(true);
  });

  it('да — относительный argv[1], приводящий к тому же файлу', () => {
    const relative = join(root, 'releases', '1.0.0', '.', 'tools', 'x.js');
    expect(isMainModule(pathToFileURL(realFile).href, relative)).toBe(true);
  });

  it('нет — импорт из другого модуля (argv[1] чужой)', () => {
    expect(isMainModule(pathToFileURL(realFile).href, join(root, 'other.js'))).toBe(false);
  });

  it('нет — argv[1] отсутствует (REPL, node -e)', () => {
    expect(isMainModule(pathToFileURL(realFile).href, undefined)).toBe(false);
  });

  it('нет, а не исключение — argv[1] указывает в никуда', () => {
    expect(isMainModule(pathToFileURL(realFile).href, join(root, 'gone', 'x.js'))).toBe(false);
  });
});

/**
 * Структурная страховка: паттерн, который сломался, нельзя вернуть копипастой
 * в следующий инструмент бандла. Проверяем исходники, а не поведение, потому
 * что цена ошибки — тихий выход нулём, который не ловится ничем.
 */
describe('инструменты бандла — точка входа', () => {
  const dir = join(import.meta.dirname, '..', '..', '..', 'scripts');
  const tools = readdirSync(dir).filter((f) => f.endsWith('.ts'));

  it('в server/scripts есть что проверять', () => {
    expect(tools.length).toBeGreaterThan(0);
  });

  it.each(tools)('%s не сравнивает import.meta.url с argv[1] напрямую', (file) => {
    const src = readFileSync(join(dir, file), 'utf8');
    expect(
      src.replace(/\s+/g, ' '),
      `${file}: сравнение путей строкой ломается при запуске через симлинк ` +
        'релиза (current/) и выходит кодом 0, ничего не сделав — используй isMainModule()',
    ).not.toMatch(/fileURLToPath\(import\.meta\.url\) === process\.argv\[1\]/);
  });
});
