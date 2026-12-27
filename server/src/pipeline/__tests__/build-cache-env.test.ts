import { describe, it, expect } from 'vitest';
import { buildCacheEnv } from '../deploy-pipeline.js';

// npm resolves its cache from HOME, and on the panel host HOME is the install
// directory the hardened unit mounts read-only. `npm install` died with ENOENT
// on mkdir ~/.npm before fetching a single package, so every local build failed.
describe('buildCacheEnv', () => {
  // The argument is paths.sharedCache — the one cache-root definition
  // (release.ts projectPaths), not a path the function derives itself.
  const env = buildCacheEnv('/srv/frostdeploy/site/shared/.cache');
  // Не всё, что отдаёт buildCacheEnv, — путь: рядом с каталогами едут флаги
  // отключения телеметрии (DO_NOT_TRACK и его диалекты). Путями считаем только
  // значения, похожие на абсолютный путь, — иначе проверка «всё внутри shared»
  // ломалась бы на каждом новом флаге.
  const pathValues = Object.entries(env).filter(([, v]) => v.startsWith('/'));

  it('keeps every cache inside the project shared directory', () => {
    expect(pathValues.length).toBeGreaterThan(0);
    for (const [, value] of pathValues) {
      expect(value.startsWith('/srv/frostdeploy/site/shared/.cache')).toBe(true);
    }
  });

  it('covers npm, yarn and pnpm, not just the default manager', () => {
    expect(Object.keys(env)).toEqual(
      expect.arrayContaining([
        'npm_config_cache',
        'YARN_CACHE_FOLDER',
        'PNPM_HOME',
        'npm_config_store_dir',
        'XDG_CACHE_HOME',
      ]),
    );
  });

  // Bootstrap активирует на сервере `pnpm@latest`, а репозиторий имеет полное
  // право пинить свою версию (`"packageManager": "pnpm@9.15.5"`). Corepack-шим
  // видит пин, хочет скачать именно её и СПРАШИВАЕТ подтверждения — в
  // неинтерактивной сборке это зависание до таймаута, а не честный отказ.
  it('lets corepack fetch a pinned packageManager without an interactive prompt', () => {
    expect(env.COREPACK_ENABLE_DOWNLOAD_PROMPT).toBe('0');
  });

  it('gives each manager its own subdirectory', () => {
    // XDG_CACHE_HOME и HOME — корни, а не каталоги отдельного менеджера: под
    // ними лежит всё остальное, и совпадать с чем-то они не обязаны.
    const paths = pathValues
      .filter(([k]) => k !== 'XDG_CACHE_HOME' && k !== 'HOME')
      .map(([, v]) => v);
    expect(new Set(paths).size).toBe(paths.length);
  });
});
