import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Форма номера — `X.Y.Z` или `X.Y.Z-rc.N`, ровно та, которую пропускает
// `scripts/release.sh` перед тегированием. Проверяется потому, что файл лежит
// на чужом диске: оборванная распаковка или правка руками не должны выводить
// произвольную строку с диска на экран панели. Регэксп живёт в shared —
// одна форма на диск (здесь) и сеть (`self-update-service.ts`).
import { RELEASE_VERSION_PATTERN } from '@fd/shared';

import { assetDir } from './asset-paths.js';

/**
 * Версия установленного релиза — та, которую панель показывает человеку.
 *
 * ОТКУДА. Из файла `VERSION` в корне релиза. Его пишет `build/assemble.sh`
 * последним шагом упаковки (`echo "${VERSION}" > "${STAGE}/VERSION"`), и он же
 * уже служит источником правды для CLI на хосте:
 *
 *   current_version() { cat "${INSTALL_DIR}/current/VERSION" ...; }
 *
 * То есть панель и `frostdeploy status` отвечают ОДНИМ файлом — разойтись в
 * показаниях они не могут. Корень релиза берётся через `assetDir()`, тот же
 * путь, которым сервер находит templates/ и migrations/: в бандле юнит ставит
 * `FD_ASSET_DIR=/opt/frostdeploy/current`, то есть каталог, в котором лежат и
 * `server.js`, и `VERSION`.
 *
 * Почему не `package.json` репозитория и не подстановка на сборке: версия
 * появляется только в момент упаковки тарбола (её задаёт тег), а корневой
 * `package.json` держит вечную `0.1.0` и к релизу отношения не имеет.
 * Подстановка через esbuild-define потребовала бы протащить номер в
 * `build/bundle.mjs`, который сейчас о версии не знает вовсе, — а файл с
 * ответом и так уже лежит рядом.
 *
 * ПОЧЕМУ ЧИТАЕТСЯ ОДИН РАЗ. Внутри одного процесса версия неизменна:
 * обновление — это новый каталог релиза и `systemctl restart`, а не подмена
 * файлов под работающим сервером. Значит, читать на каждый запрос незачем.
 */

/** Ответ для запуска из исходников: файла `VERSION` в репозитории нет. */
export const DEV_VERSION = 'dev';

let cached: string | undefined;

/** Прочитать версию заново, минуя кэш. Нужен тестам и `resetAppVersion`. */
export function readAppVersion(): string {
  let raw: string;
  try {
    raw = readFileSync(join(assetDir(), 'VERSION'), 'utf8');
  } catch {
    // Нет файла, каталог вместо файла, нет прав — всё это «мы не в релизе»
    // либо «релиз повреждён». Ни один из случаев не повод не подняться:
    // версия в углу экрана не стоит упавшей панели.
    return DEV_VERSION;
  }

  const first = raw.split('\n', 1)[0]?.trim() ?? '';
  return RELEASE_VERSION_PATTERN.test(first) ? first : DEV_VERSION;
}

/** Версия текущего релиза, прочитанная один раз за жизнь процесса. */
export function appVersion(): string {
  cached ??= readAppVersion();
  return cached;
}

/** Сбросить кэш — только для тестов, которые двигают `FD_ASSET_DIR`. */
export function resetAppVersionCache(): void {
  cached = undefined;
}
