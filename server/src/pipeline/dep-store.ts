import { shellQuote } from '../lib/executor/index.js';
import type { Executor } from '../lib/executor/index.js';

/**
 * Хранилище зависимостей, переживающее релизы.
 *
 * Каждый релиз — это `rsync` чекаута в новый каталог **без** `node_modules`
 * (release.ts), поэтому до этого модуля каждый деплой ставил зависимости с
 * нуля: `npm ci` разворачивал десятки тысяч файлов, `python3 -m venv` собирал
 * окружение заново — при том что lock-файл не менялся неделями. Кэши пакетных
 * менеджеров (`buildCacheEnv`) убирали из этого только скачивание, но не
 * распаковку и не линковку.
 *
 * Зависимости выносятся из релиза **симлинком**, а не копией и не hardlink'ом:
 * копия каждого релиза раздувала бы дерево на те же десятки тысяч файлов,
 * которых мы и хотели избежать, а слот обязан пережить релиз, который его
 * породил. Экономии на обходах дерева этот выбор БОЛЬШЕ НЕ ДАЁТ: `chown -R`
 * симлинк действительно не разыменует, но панель теперь на каждом деплое
 * проводит сам слот через `--build-reclaim` (`finishDepSlot`), то есть тот же
 * `chown -R`/`chmod -R` по зависимостям всё равно происходит — просто отдельно
 * от каталога релиза.
 *
 * Модель — content-addressed слот:
 *
 *   <shared>/.cache/deps/<service>/<key>/node_modules   (или /.venv)
 *   <shared>/.cache/deps/<service>/<key>/.fd-complete   маркер завершённости
 *
 * `key` = хэш lock-файла и команды установки. Совпал — релиз получает симлинк и
 * установка не выполняется вовсе; не совпал — обычная установка, и её результат
 * переезжает в новый слот. Слоты живут по LRU (DEP_STORE_KEEP), а `.fd-complete`
 * ставится последним, чтобы прерванная установка не выглядела как готовый слот.
 *
 * Владение слотом — граница между этим модулем и остальным пайплайном.
 * Ключ, решение «попадание/промах» и путь слота считает ПАНЕЛЬ
 * (`resolveDepSlot`), ДО setUpBuildIsolation — только так она может после
 * сборки вернуть слот себе через root-хелпер (`finishDepSlot`). Раньше это
 * решал сам скрипт установки, выполняющийся от имени сборщика (BuildRunner):
 * панель не знала путь слота заранее, слот оставался во владении сборщика, и
 * рантайм-пользователь сайта не мог прочитать по симлинку собственные
 * зависимости — так уронило живой сайт 13.08.2026. Сам скрипт установки
 * (`depInstallScript`) по-прежнему выполняется через BuildRunner — он трогает
 * дерево релиза, а после `takeBuildOwnership` оно панели не принадлежит — но
 * решает только «что делать со слотом по уже известному пути», а не «какой
 * это путь».
 *
 * Инварианты, на которых всё держится:
 *
 * 1. **Неизменяемы ПАКЕТЫ, а не слот.** Установленное дерево пакетов — чистая
 *    функция lock-файла и команды установки (это и есть ключ), поэтому
 *    попадание в кэш не запускает установку заново. Но сам слот при попадании
 *    ПЕРЕИСПОЛЬЗУЕТСЯ живым релизом и следующей сборкой одновременно: скрипт
 *    попадания делает `rm -rf` производных артефактов (DEP_REUSE_PURGE), а
 *    сборка кладёт внутрь `node_modules` новые файлы этого коммита
 *    (`.astro/data-store.json`). То есть содержимое слота во время сборки
 *    МЕНЯЕТСЯ под живым релизом, который на него ссылается. Рантайм это
 *    переживает: и SSR-бандл, и content-layer store уезжают в `dist` релиза,
 *    а под живым релизом меняются только производные файлы, не пакеты.
 * 2. **Откат не должен упереться в удалённый слот.** DEP_STORE_KEEP — это
 *    KEEP_RELEASES плюс запас: пять последних релизов используют не более пяти
 *    ключей, а запас покрывает слоты, которых нет ни у одного релиза (промах,
 *    чей деплой не доехал до активации). Попадание в кэш обновляет mtime слота
 *    (`touch`), то есть LRU считает именно использование, а не создание.
 * 3. **Кэш не имеет права уронить деплой.** Любой отказ хранилища —
 *    предупреждение в лог и обычная установка в дерево релиза.
 * 4. **Ссылки на локальные пакеты кэшировать нельзя** (`lockFileIsCacheable`):
 *    `node_modules/<pkg> -> ../../packages/foo` — относительная ссылка, которая
 *    после переезда в общий слот указывает в никуда.
 */

/**
 * Сколько слотов держать на сервис: KEEP_RELEASES (5, release.ts) плюс запас в
 * три слота — см. инвариант 2. Запас, а не ровно KEEP_RELEASES, потому что
 * слоты и релизы считаются НЕ одинаково: неудавшийся деплой оставляет слот, не
 * оставив релиза, и без запаса такой мусор вытеснял бы слот, на который прямо
 * сейчас смотрит живой релиз, — откат упёрся бы в битый симлинк.
 */
export const DEP_STORE_KEEP = 8;

/** Отключение хранилища целиком, на случай если оно поведёт себя неожиданно на живом сервере. */
export function depStoreEnabled(): boolean {
  return process.env.FD_DEP_STORE !== '0';
}

/** Корень слотов сервиса: `<shared>/.cache/deps/<service>`. Per service, как и framework-cache. */
export function depStoreRoot(sharedCache: string, serviceName: string): string {
  return `${sharedCache}/deps/${serviceName}`;
}

/**
 * Есть ли в lock-файле ссылки на локальные пакеты (workspaces, `link:`,
 * `file:`-каталоги). Такой `node_modules` держит относительные симлинки наружу и
 * переезда в общий слот не переживёт — для таких проектов хранилище выключается.
 *
 * Внутренняя: единственный потребитель — resolveDepSlot. Читается панелью, ДО
 * передачи дерева сборщику (см. detectServiceInstall в deploy-pipeline.ts).
 * Ошибка чтения трактуется как «нельзя» — направление безопасное.
 */
async function lockFileIsCacheable(
  executor: Executor,
  appDir: string,
  lockFile: string,
): Promise<boolean> {
  const result = await executor.execShell(
    `grep -qE '"link": *true|(^|[^[:alnum:]])(link|workspace|portal):' ${shellQuote(`${appDir}/${lockFile}`)}`,
    { allowNonZero: true },
  );
  // 0 — нашлось (нельзя), 1 — не нашлось (можно), прочее — файл не прочитан.
  return result.exitCode === 1;
}

/** Каталог зависимостей, который переезжает в слот. */
function depsDirFor(kind: 'node' | 'python'): 'node_modules' | '.venv' {
  return kind === 'python' ? '.venv' : 'node_modules';
}

export interface DepSlot {
  /** Каталог слота: <sharedCache>/deps/<service>/<key> */
  path: string;
  /** Корень слотов сервиса: <sharedCache>/deps/<service> */
  root: string;
  /** Первые 16 символов sha256 — то, что видно в логе. */
  key: string;
  /** Слот уже готов (есть .fd-complete) — установка не нужна. */
  hit: boolean;
  /** 'node_modules' | '.venv' */
  depsDir: string;
}

/**
 * Может ли панель работать с корнем слотов: создать его (или он уже есть) И
 * войти внутрь. Одной командой, потому что интересен именно совокупный ответ.
 *
 * `mkdir -p` на существующем каталоге — no-op с кодом 0, но на каталоге,
 * недоступном из-за прав РОДИТЕЛЯ, он падает: `stat` через закрытый каталог —
 * это EACCES. Оба случая ниже и разделяются: сначала создать, потом убедиться,
 * что панель туда действительно ходит.
 */
async function panelOwnsStoreRoot(executor: Executor, root: string): Promise<boolean> {
  const q = shellQuote(root);
  const probe = await executor.execShell(
    `mkdir -p ${q} 2>/dev/null && test -x ${q} && test -r ${q} && ls -A ${q} >/dev/null 2>&1`,
    { allowNonZero: true },
  );
  return probe.exitCode === 0;
}

/**
 * Панель, ДО изоляции (setUpBuildIsolation): считает ключ, решает
 * попадание/промах, готовит каталог слотов. Возвращает `null`, когда кэш для
 * этого сервиса неприменим — тогда `depInstallScript(null, ...)` вернёт
 * исходную команду установки байт в байт, деплой идёт как раньше.
 *
 * `migrateStore` — разовая починка серверов, где уже отработала багованная
 * версия кэша (см. ниже, в теле). Отсутствует (`null`/`undefined`) — починка
 * невозможна, и тогда недоступный корень слотов просто выключает кэш.
 */
export async function resolveDepSlot(
  executor: Executor,
  opts: {
    sharedCache: string;
    serviceName: string;
    appDir: string;
    kind: 'node' | 'python';
    installCmd: string;
    lockFile: string | null;
    /** Вернуть панели весь `shared/.cache` root-хелпером. Зовётся не более
     *  одного раза на сервер — после успеха панель в корень слотов входит. */
    migrateStore?: (() => Promise<void>) | null;
    onLog?: (line: string) => void;
  },
): Promise<DepSlot | null> {
  if (!depStoreEnabled() || opts.lockFile === null) return null;
  if (!(await lockFileIsCacheable(executor, opts.appDir, opts.lockFile))) return null;

  // Ключ — содержимое lock-файла И команда установки: смена флагов
  // (--omit=dev, --ignore-scripts) меняет результат при том же lock-файле.
  // sha256sum — coreutils (целевые хосты), shasum — macOS (там гоняются тесты).
  const lockPath = `${opts.appDir}/${opts.lockFile}`;
  const script = `{ cat ${shellQuote(lockPath)}; echo ${shellQuote(opts.installCmd)}; } | { sha256sum 2>/dev/null || shasum -a 256; }`;
  const hashResult = await executor.execShell(script, { allowNonZero: true });
  const hashLine = hashResult.stdout.trim();
  if (hashResult.exitCode !== 0 || !hashLine) return null;
  const key = hashLine.slice(0, 16);
  if (!key) return null;

  const root = depStoreRoot(opts.sharedCache, opts.serviceName);
  const path = `${root}/${key}`;

  // Корень слотов создаёт и держит ПАНЕЛЬ: `--build-reclaim` выводит владельца
  // из РОДИТЕЛЯ слота (scripts/fd-create-user, `resolve_in_tree` + `stat -c %U`
  // на dirname), и если корень принадлежит сборщику, возврат вернёт слот
  // сборщику же — то есть ничего не изменит.
  //
  // На серверах, где успела отработать багованная версия (до 14.08.2026),
  // корень слотов создал СБОРЩИК изнутри скрипта установки, и он лежит как
  // `fd-<project>:fd-<project> 0750`. Панель туда не входит вовсе, и всё
  // ломается бесшумно: `test -f <key>/.fd-complete` даёт EACCES → «промах» →
  // сборщик пересоздаёт слот у себя → finishDepSlot не видит даже каталога →
  // релиз активируется с нечитаемыми зависимостями, и сайт падает второй раз.
  // Поэтому — разовая миграция существующим root-хелпером по ВСЕМУ
  // `shared/.cache`: его родитель `shared` принадлежит панели, значит
  // `--build-reclaim` выведет владельца правильно и вернёт кэш панели как
  // `frostdeploy:fd-<project>` с `g+rX`; право записи сборщику вернёт `--grant`,
  // который и так идёт в начале каждого деплоя (`chmod -R g+rwX shared`).
  //
  // Одноразовость — по факту, а не по флагу: после успешной миграции панель в
  // корень входит, и условие ниже на следующих деплоях не срабатывает.
  //
  // Место законное с точки зрения docs/build-isolation.md §5 («чтения до
  // передачи владения, правки после возврата»): правило про КАТАЛОГ РЕЛИЗА,
  // который в этот момент ещё не отдан сборщику (setUpBuildIsolation вызывается
  // позже), а `shared/` вообще не участвует в передаче владения — он
  // принадлежит панели весь деплой.
  if (!(await panelOwnsStoreRoot(executor, root))) {
    if (!opts.migrateStore) return null;
    try {
      await opts.migrateStore();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      opts.onLog?.(
        `⚠ Dependency cache is owned by the build user and could not be returned to the panel ` +
          `(${message}) — caching disabled for this deploy`,
      );
      return null;
    }
    if (!(await panelOwnsStoreRoot(executor, root))) {
      opts.onLog?.(
        `⚠ Dependency cache is still not reachable by the panel — caching disabled for this deploy`,
      );
      return null;
    }
    opts.onLog?.(
      `Dependency cache: returned ${opts.sharedCache} to the panel (one-time migration after the 13.08.2026 ownership fix)`,
    );
  }

  const hitResult = await executor.execShell(`test -f ${shellQuote(`${path}/.fd-complete`)}`, {
    allowNonZero: true,
  });

  return { path, root, key, hit: hitResult.exitCode === 0, depsDir: depsDirFor(opts.kind) };
}

/**
 * Файлы внутри `depsDir`, производные от коммита, а не от установки — их
 * нельзя переиспользовать при попадании в кэш. Единственная запись сегодня —
 * `data-store.json`: как объяснено у `FRAMEWORK_CACHES` в
 * `framework-cache.ts`, это content-layer store ИМЕННО этого коммита, и он не
 * должен быть виден следующей сборке (в отличие от `.astro/assets` — тот
 * общий кэш фреймворка и живёт своей симлинк-жизнью отдельно).
 */
export const DEP_REUSE_PURGE: readonly string[] = ['.astro/data-store.json'];

/**
 * Скрипт установки для BuildRunner — выполняется от имени сборщика, внутри
 * окна изоляции, потому что трогает дерево релиза (после `takeBuildOwnership`
 * панели оно не принадлежит). `slot === null` → ровно `spec.installCmd`, без
 * изменений: так кэш остаётся прозрачным, когда он неприменим.
 *
 * LRU-уборки и `touch` здесь больше НЕТ — их делает панель (`finishDepSlot`)
 * после возврата слота себе.
 */
export function depInstallScript(
  slot: DepSlot | null,
  spec: {
    installCmd: string;
    kind: 'node' | 'python';
    venvInstallCmd?: (venvPath: string) => string;
  },
): string {
  if (!slot) return spec.installCmd;

  const dq = shellQuote(slot.depsDir);
  const slotQ = shellQuote(slot.path);

  if (slot.hit) {
    const lines = [
      `set -e`,
      `rm -rf ${dq}`,
      `ln -sfn ${shellQuote(`${slot.path}/${slot.depsDir}`)} ${dq}`,
    ];
    if (spec.kind === 'node') {
      for (const rel of DEP_REUSE_PURGE) {
        lines.push(`rm -rf ${shellQuote(`${slot.depsDir}/${rel}`)}`);
      }
    }
    lines.push(`echo "Dependencies: reused from cache (${slot.key}) — install skipped"`);
    return lines.join('\n');
  }

  if (spec.kind === 'python') {
    // venv не перемещаем: в bin/* и pyvenv.cfg зашиты абсолютные пути, поэтому
    // окружение сразу создаётся в слоте.
    return [
      `set -e`,
      `if mkdir -p ${slotQ} 2>/dev/null; then`,
      `  rm -rf ${slotQ}`,
      `  mkdir -p ${slotQ}`,
      `  ${spec.venvInstallCmd!(`${slot.path}/.venv`)}`,
      `  : > ${shellQuote(`${slot.path}/.fd-complete`)}`,
      `  rm -rf .venv`,
      `  ln -sfn ${shellQuote(`${slot.path}/.venv`)} .venv`,
      `  echo "Dependencies: cached for reuse (${slot.key})"`,
      `else`,
      `  echo "⚠ Dependencies: cache unavailable — installing into the release"`,
      `  ${spec.installCmd}`,
      `fi`,
    ].join('\n');
  }

  return [
    `set -e`,
    spec.installCmd,
    // Установка могла не создать каталог вовсе (проект без зависимостей —
    // `npm ci` с пустым lock-файлом не создаёт node_modules). Кэшировать нечего.
    `if [ -d ${dq} ] && [ ! -L ${dq} ]; then`,
    `  if rm -rf ${slotQ} ${shellQuote(`${slot.path}.tmp`)} && mkdir -p ${shellQuote(`${slot.path}.tmp`)} && mv ${dq} ${shellQuote(`${slot.path}.tmp/${slot.depsDir}`)}; then`,
    `    : > ${shellQuote(`${slot.path}.tmp/.fd-complete`)}`,
    `    mv ${shellQuote(`${slot.path}.tmp`)} ${slotQ}`,
    `    ln -sfn ${shellQuote(`${slot.path}/${slot.depsDir}`)} ${dq}`,
    `    echo "Dependencies: cached for reuse (${slot.key})"`,
    `  else`,
    `    echo "⚠ Dependencies: could not cache — continuing with an in-tree ${slot.depsDir}"`,
    `    if [ -d ${shellQuote(`${slot.path}.tmp/${slot.depsDir}`)} ]; then mv ${shellQuote(`${slot.path}.tmp/${slot.depsDir}`)} ${dq}; fi`,
    `    rm -rf ${shellQuote(`${slot.path}.tmp`)} || true`,
    `  fi`,
    `fi`,
  ].join('\n');
}

/**
 * Панель, ПОСЛЕ возврата каталога релиза (после сборки, вне окна изоляции):
 * вернуть слот себе, отметить использование, убрать лишние слоты.
 *
 * Порядок важен: сначала возврат владения, потом всё остальное — панель не
 * владеет слотом, пока не вернёт его себе. Ошибки best-effort — деплой уже
 * состоялся, кэш не имеет права его испортить постфактум.
 */
export async function finishDepSlot(
  executor: Executor,
  slot: DepSlot,
  opts: {
    /** Вернуть слот панели (root-хелпер chown). null — панель и так владеет
     *  слотом (например, локальный сервер без build-own). */
    reclaim: ((slotPath: string) => Promise<void>) | null;
    onLog: (l: string) => void;
    keep?: number;
  },
): Promise<void> {
  // «Слота нет» и «панель не может в него заглянуть» — РАЗНЫЕ случаи, и
  // склеивать их нельзя: первый законен (промах, где установка ничего не
  // создала — проект без зависимостей), второй означает, что возврат владения
  // не состоится и сайт получит нечитаемые зависимости. Именно на склейке этих
  // двух случаев баг 13.08.2026 проходил бесшумно.
  //
  // Отличить их через `test -d` в одиночку невозможно: если родитель недоступен,
  // `test -d` тоже даёт ненулевой код. Поэтому вопрос задаётся и про корень.
  const stateResult = await executor.execShell(
    `if [ -d ${shellQuote(slot.path)} ]; then echo present; ` +
      `elif [ -x ${shellQuote(slot.root)} ] && [ -r ${shellQuote(slot.root)} ]; then echo absent; ` +
      `else echo unknown; fi`,
    { allowNonZero: true },
  );
  const state = stateResult.stdout.trim();
  if (state === 'absent') return;
  if (state !== 'present') {
    opts.onLog(
      `⚠ Dependency cache slot ${slot.key} is not reachable by the panel — ownership was not returned; ` +
        `the site may not be able to read its dependencies`,
    );
    return;
  }

  if (opts.reclaim) {
    try {
      await opts.reclaim(slot.path);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      opts.onLog(`⚠ Could not return the dependency cache to the panel: ${message}`);
      // Панель слотом не владеет — touch и уборка сейчас были бы вводящей в
      // заблуждение записью в чужой каталог.
      return;
    }
  }

  // touch по каталогу слота — отметка «использован» для LRU (mtime).
  await executor.exec('touch', [slot.path], { allowNonZero: true });

  const keep = opts.keep ?? DEP_STORE_KEEP;
  // Осиротевшие `<key>.tmp` — след установки, которую убили между `mkdir .tmp`
  // и `mv` (промах, node). Слотом такой каталог не является никогда: в нём нет
  // `.fd-complete`, на него не смотрит ни один релиз. Убираем сразу, и главное —
  // НЕ считаем его слотом ниже: иначе мусор занимал бы место в окне keep и мог
  // вытеснить слот, на который смотрит ЖИВОЙ релиз, а откат упёрся бы в битый
  // симлинк.
  await executor.execShell(`rm -rf ${shellQuote(slot.root)}/*.tmp 2>/dev/null || true`, {
    allowNonZero: true,
  });

  // LRU-уборка: всё, что старше keep последних использований, кроме текущего
  // слота — его не трогаем НИКОГДА, даже если несколько установок в пределах
  // одной секунды делают порядок `ls -t` непредсказуемым.
  const listResult = await executor.execShell(`ls -1dt ${shellQuote(slot.root)}/*/ 2>/dev/null`, {
    allowNonZero: true,
  });
  const stale = listResult.stdout
    .split('\n')
    .map((l) => l.trim().replace(/\/$/, ''))
    .filter((l) => l.length > 0 && !l.endsWith('.tmp'))
    .slice(keep)
    .filter((l) => l !== slot.path);

  for (const old of stale) {
    opts.onLog(`Pruning dependency cache ${old.slice(old.lastIndexOf('/') + 1)}`);
    await executor.execShell(`rm -rf ${shellQuote(old)} || true`, { allowNonZero: true });
  }
}
