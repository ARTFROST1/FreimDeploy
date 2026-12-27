/**
 * Переменные окружения, которыми распоряжается сама платформа.
 *
 * Владелец волен задать любую из них руками — панель не запрещает и не должна:
 * бывает внешний Postgres, бывает приложение, которому нужен свой `PORT`. Но
 * молча принять такую переменную ИМПОРТОМ `.env`-файла — значит принять мину:
 * дефект A3 живого деплоя InstaSlider (2026-09-01). Владелец импортировал
 * dev-`.env` на шаге «Переменные» мастера, в нём `DATABASE_URL` смотрел на
 * `localhost:5432` с ролью разработчика; управляемая база при этом не
 * создавалась вовсе. Итог: `api` и `worker` в crash-loop с
 * `28P01 password authentication failed`, при том что деплой в панели выглядел
 * завершённым (юниты «стартовали»). Платформа повела себя правильно ПОЗЖЕ —
 * при попытке создать базу отказалась перезаписывать чужую переменную (409
 * `ENV_KEY_TAKEN`) с внятным текстом. Правильное предупреждение в неправильный
 * момент.
 *
 * Список — один на всю платформу, и это не косметика: расходятся — панель
 * предупреждает не о том, что потом ломается. Кто пишет эти значения:
 *
 * - `DATABASE_URL` — `createDatabase` в `server/src/services/database-service.ts`
 *   (через `upsertProjectEnvVar`, см. карту `docs/map/pipeline.md`);
 * - `PORT` — юнит systemd, строкой `Environment=PORT=<порт>`
 *   (`server/src/pipeline/systemd-unit.ts`); порт выделяет `allocatePort`;
 * - `FD_*` — платформенный слой env: `FD_SVC_<ИМЯ>_PORT` (порты соседних
 *   сервисов, инвариант 18), `FD_SHARED_DIR` (каталог проекта, переживающий
 *   релизы, — инвариант 20) и `FD_BUILD_CACHE_DIR` в окружении сборки
 *   (`server/src/pipeline/deploy-pipeline.ts`).
 */

/** Ключ, под которым управляемая база пишет свою строку подключения. */
export const DATABASE_URL_KEY = 'DATABASE_URL';

/** Префикс, зарезервированный платформой под свои переменные. */
export const PLATFORM_ENV_PREFIX = 'FD_';

/** Один платформенный ключ и объяснение, почему он платформенный. */
export interface PlatformEnvKeyNote {
  key: string;
  /** Готовая фраза для панели — почему эту переменную задавать руками рискованно. */
  reason: string;
}

/** Точные совпадения; префикс `FD_` проверяется отдельно. */
const EXACT: Record<string, string> = {
  [DATABASE_URL_KEY]:
    'строку подключения пишет управляемая база — со своим значением её нельзя будет создать, а сервисы уйдут на чужой Postgres',
  PORT: 'порт web-сервису выделяет платформа и передаёт юниту сама',
};

/**
 * Платформенные ключи среди `keys` — в том же порядке, без повторов.
 *
 * Совпадение точное (`DATABASE_URL_POOL` — не `DATABASE_URL`) и по префиксу,
 * привязанному к началу ключа (`MY_FD_X` — не платформенный), той же логикой,
 * что у `isBuildExposed`.
 */
export function platformManagedEnvKeys(keys: Iterable<string>): PlatformEnvKeyNote[] {
  const seen = new Set<string>();
  const found: PlatformEnvKeyNote[] = [];
  for (const key of keys) {
    if (seen.has(key)) continue;
    const exact = EXACT[key];
    if (exact) {
      seen.add(key);
      found.push({ key, reason: exact });
    } else if (key.startsWith(PLATFORM_ENV_PREFIX)) {
      seen.add(key);
      found.push({
        key,
        reason: `префикс ${PLATFORM_ENV_PREFIX} платформа занимает под свои переменные (порты соседних сервисов, каталог кэша сборки)`,
      });
    }
  }
  return found;
}
