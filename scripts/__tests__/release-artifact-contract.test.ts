import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * ЗАМОК РЕЛИЗНОГО АРТЕФАКТА. Фаза 0 переименования FrostDeploy → Freim Deploy.
 *
 * Два звена цепочки обновления парка, у которых нет ни одного владельца в
 * одном файле: обе стороны договорённости лежат в РАЗНЫХ файлах, и правка
 * одной стороны сегодня проходит зелёным CI.
 *
 *  1. ИМЯ КАТАЛОГА ВНУТРИ ТАРБОЛА. `build/assemble.sh` его создаёт;
 *     `scripts/dist/install.sh` и `scripts/dist/frostdeploy` ищут его через
 *     `mv "${RELEASES_DIR}/<имя>" "${RELEASES_DIR}/${VERSION}"`. Если имена
 *     разъедутся, обновление умрёт МЕЖДУ распаковкой и переключением симлинка
 *     — там, где автооткат уже не работает: релиз распакован, `current` ещё на
 *     старом, `mv` вернул ошибку. И это происходит на машине, где стоит СТАРЫЙ
 *     CLI, которого мы никогда не поправим задним числом.
 *     Поэтому имя достаётся регуляркой из ВСЕХ ТРЁХ файлов и сравнивается
 *     между собой: тест обязан падать при расхождении, а не только при правке
 *     одного конкретного файла.
 *
 *  2. ЕДИНСТВЕННОСТЬ АССЕТА ПО СУФФИКСУ. Оба скрипта резолвят ассет релиза
 *     через `jq '.assets[] | select(.name|endswith("…")) | .id'` и кладут
 *     результат в переменную БЕЗ `head -1`. Два ассета с одним суффиксом дают
 *     многострочный id — и `curl .../assets/<две строки>` ломается сразу у
 *     всего парка. Шаг «Verify the release actually has every asset» в
 *     release.yml проверяет, что каждый нужный ассет ПРИСУТСТВУЕТ, но не что
 *     он один такой. Здесь — про единственность.
 */

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');

const ASSEMBLE = 'build/assemble.sh';
const INSTALLER = 'scripts/dist/install.sh';
const CLI = 'scripts/dist/frostdeploy';
const WORKFLOW = '.github/workflows/release.yml';

describe('native runtime dependency provenance', () => {
  const assemble = read(ASSEMBLE);
  const runtimePackage = JSON.parse(read('build/runtime-package/package.json')) as {
    dependencies: Record<string, string>;
  };
  const lock = read('pnpm-lock.yaml');

  it('deploys the exact better-sqlite3 version from the committed pnpm lock', () => {
    expect(runtimePackage.dependencies['better-sqlite3']).toBe('11.10.0');
    expect(lock).toContain('build/runtime-package:');
    expect(lock).toMatch(
      /build\/runtime-package:[\s\S]*?better-sqlite3:[\s\S]*?specifier: 11\.10\.0[\s\S]*?version: 11\.10\.0/,
    );
    expect(lock).toMatch(/better-sqlite3@11\.10\.0:\n\s+resolution: \{integrity: sha512-/);
    expect(assemble).toContain('--filter frostdeploy-runtime deploy --prod');
  });

  it('does not perform a mutable npm install or discard lock evidence', () => {
    expect(assemble).not.toMatch(/^\s*npm install|better-sqlite3@\^/m);
    expect(assemble).toContain('"${ROOT}/pnpm-lock.yaml" "${STAGE}/"');
    expect(assemble).not.toMatch(/rm\s+-f\s+"\$\{STAGE\}\/package-lock\.json"/);
  });
});

/** Достаёт из shell-исходника единственное совпадение группы 1. */
function extractOne(source: string, re: RegExp, where: string): string {
  const m = source.match(re);
  expect(m, `${where}: не найдено ${re}. Раскладка релиза изменилась?`).not.toBeNull();
  return m![1];
}

describe('имя каталога внутри тарбола — одно на три файла', () => {
  const assemble = read(ASSEMBLE);
  const installer = read(INSTALLER);
  const cli = read(CLI);

  // Производитель: assemble.sh создаёт каталог и кладёт его в tar.
  const stagedDir = extractOne(
    assemble,
    /^STAGE="\$\{ROOT\}\/dist\/stage\/([^"]+)"$/m,
    `${ASSEMBLE} (STAGE)`,
  );
  const taredDir = extractOne(
    assemble,
    /tar -czf "\$\{TARBALL\}" -C "\$\{ROOT\}\/dist\/stage" "([^"]+)"/,
    `${ASSEMBLE} (tar -czf)`,
  );

  // Потребители: оба скрипта переименовывают распакованный каталог в версию.
  const installerMv = extractOne(
    installer,
    /mv "\$\{RELEASES_DIR\}\/([^"]+)" "\$\{RELEASES_DIR\}\/\$\{VERSION\}"/,
    `${INSTALLER} (mv)`,
  );
  const cliMv = extractOne(
    cli,
    /mv "\$\{RELEASES_DIR\}\/([^"]+)" "\$\{RELEASES_DIR\}\/\$\{VERSION\}"/,
    `${CLI} (mv)`,
  );

  it('assemble.sh кладёт в tar ровно тот каталог, который сам собрал', () => {
    expect(
      taredDir,
      `${ASSEMBLE}: staging-каталог «${stagedDir}», а в tar кладётся «${taredDir}»`,
    ).toBe(stagedDir);
  });

  it('install.sh и frostdeploy ищут ровно то имя, которое кладёт assemble.sh', () => {
    const message =
      'Имя каталога внутри тарбола разъехалось между производителем и ' +
      'потребителем:\n' +
      `  ${ASSEMBLE}  создаёт  ${stagedDir}\n` +
      `  ${INSTALLER}  ищет     ${installerMv}\n` +
      `  ${CLI}       ищет     ${cliMv}\n\n` +
      'Обновление на живой машине упадёт МЕЖДУ распаковкой и переключением ' +
      'симлинка, где автооткат уже не спасает. И то же имя ищет CLI, который ' +
      'УЖЕ стоит на чужих серверах — его версию этого `mv` мы поправить не ' +
      'можем в принципе. Имя каталога заморожено навсегда.';
    expect(installerMv, message).toBe(stagedDir);
    expect(cliMv, message).toBe(stagedDir);
  });

  it('имя каталога — это префикс плюс ${VERSION}, а не голая версия', () => {
    // Форма имени тоже контракт: старый CLI подставляет ${VERSION} и ждёт
    // ровно `<префикс>-<версия>`.
    expect(stagedDir).toMatch(/^\S+-\$\{VERSION\}$/);
  });
});

describe('ассеты релиза: на каждый суффикс-резолвер ровно один ассет', () => {
  /** Суффиксы, по которым скрипт выбирает ассет: select(.name|endswith("…")). */
  function resolverSuffixes(source: string, where: string): string[] {
    const found = [...source.matchAll(/select\(\.name\|endswith\("([^"]+)"\)\)/g)].map((m) => m[1]);
    expect(
      found.length,
      `${where}: не найдено ни одного select(.name|endswith(…)) — резолв ассета переписан?`,
    ).toBeGreaterThan(0);
    return found;
  }

  const installerSuffixes = resolverSuffixes(read(INSTALLER), INSTALLER);
  const cliSuffixes = resolverSuffixes(read(CLI), CLI);

  function publishedAssets(): string[] {
    const workflow = read(WORKFLOW);
    const base = workflow.match(/^\s*base="([^"]+)"$/m)?.[1];
    const upload = workflow.match(/^\s*gh release upload [^\n]+\\\n([^\n]+)/m);
    expect(base, 'release.yml: missing asset base name').toBeDefined();
    expect(upload, 'release.yml: missing upload arguments').not.toBeNull();
    const assets = [...upload![1].matchAll(/"dist\/([^"]+)"/g)];
    expect(assets.length, 'release.yml: missing uploaded assets').toBeGreaterThan(0);
    return assets.map((match) =>
      match[1].replace('${base}', base!).replaceAll('${VERSION}', '0.2.0-rc.99'),
    );
  }

  const assets = publishedAssets();

  it('install.sh и frostdeploy резолвят ассеты по одним и тем же суффиксам', () => {
    // Разъехавшиеся суффиксы = установка и обновление тянут разные файлы.
    expect(new Set(cliSuffixes)).toEqual(new Set(installerSuffixes));
  });

  for (const suffix of new Set([...installerSuffixes, ...cliSuffixes])) {
    it(`суффиксу "${suffix}" соответствует ровно один публикуемый ассет`, () => {
      const matches = assets.filter((name) => name.endsWith(suffix));
      expect(
        matches.length,
        `Суффикс "${suffix}" совпадает с ${matches.length} ассетами релиза ` +
          `(${matches.join(', ') || 'ни с одним'}).\n` +
          `Опубликованные ассеты: ${assets.join(', ')}.\n\n` +
          'Резолв в install.sh и в CLI — `ASSET_ID="$(… endswith("' +
          suffix +
          '") … .id)"` БЕЗ `head -1`. Ноль совпадений — ассет не найден; два ' +
          'и больше — id приезжает многострочным, и запрос к GitHub ломается ' +
          'сразу у всего парка, включая машины со старым CLI. Шаг проверки ' +
          'релиза в release.yml ловит только отсутствие ассета, не дубль.',
      ).toBe(1);
    });
  }
});
