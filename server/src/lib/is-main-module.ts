import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * «Меня запустили как CLI?» — для инструментов бандла (server/scripts/*.ts).
 *
 * ─── Почему не однострочник ────────────────────────────────────────────────
 *
 * Очевидная запись —
 *
 *     fileURLToPath(import.meta.url) === process.argv[1]
 *
 * — молча ломается на боевом хосте (BKP-F9, живой прогон 2026-08-16). Релизы
 * лежат в `/opt/frostdeploy/releases/<версия>/`, а работают через симлинк
 * `/opt/frostdeploy/current`. Node резолвит `import.meta.url` до РЕАЛЬНОГО
 * пути, а `process.argv[1]` оставляет ровно тем, что дали в командной строке.
 * Вызов `node /opt/frostdeploy/current/tools/fd-snapshot.js` сравнивает
 * `/opt/frostdeploy/releases/0.2.0-rc.70/tools/fd-snapshot.js` с
 * `/opt/frostdeploy/current/tools/fd-snapshot.js`, получает false —
 * и процесс завершается КОДОМ 0, ничего не сделав.
 *
 * Ноль вместо ошибки — вот что делает эту ошибку дорогой: вызывающий агент
 * бэкапов видел успех, клал в репозиторий пустой staging и рапортовал зелёный
 * бэкап панели, в котором не было ни одной базы. Тесты не ловили: они зовут
 * инструмент по настоящему пути, симлинка `current` в них нет.
 *
 * Сравнение по realpath снимает и этот случай, и относительный argv[1]
 * (`node tools/fd-snapshot.js`), и `/opt/./frostdeploy/…`.
 *
 * Быстрый путь по строкам оставлен первым: он покрывает обычный запуск и не
 * трогает диск. `realpathSync` может бросить (файл исчез, битый симлинк) —
 * тогда ответ «нет»: не запустить CLI хуже, чем упасть с ENOENT, но обе беды
 * меньше, чем молча выйти нулём (см. выше).
 */
export function isMainModule(moduleUrl: string, argv1 = process.argv[1]): boolean {
  if (argv1 === undefined) return false;
  const modulePath = fileURLToPath(moduleUrl);
  if (modulePath === argv1) return true;
  try {
    return realpathSync(modulePath) === realpathSync(argv1);
  } catch {
    return false;
  }
}
