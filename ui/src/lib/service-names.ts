/**
 * Имена сервисов в мастере создания проекта — чистая половина шага
 * «Обнаружены сервисы» (`ui/src/pages/new-project.tsx`).
 *
 * Живёт здесь, а не в странице: фронт-тесты CI не импортируют `.tsx`
 * (react на этапе тестов не установлен — см. `docs/map/ui.md`).
 */

/** Предел имени сервиса — `serviceNameSchema` в `packages/shared/src/validators/service.ts`. */
const MAX_SERVICE_NAME_LEN = 32;

/**
 * Suffixes `base` with -2, -3, ... until it's not in `taken`, then reserves
 * it. Разводит настоящие коллизии имён между обнаруженными сервисами: два
 * каталога репозитория могут санироваться в одно имя, а `createService`
 * ответит на дубль 409, и цикл создания в мастере молча оборвётся за общим
 * тостом — с уже созданной частью сервисов на руках.
 *
 * Обрезается так, чтобы результат остался в пределах 32 символов; `base` уже
 * валиден (вывод детектора), а любой префикс валидной строки
 * `[a-z0-9][a-z0-9-]*` валиден сам по себе.
 */
export function ensureUniqueName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  let n = 2;
  let candidate = base;
  do {
    const suffix = `-${n}`;
    candidate = `${base.slice(0, MAX_SERVICE_NAME_LEN - suffix.length)}${suffix}`;
    n++;
  } while (taken.has(candidate));
  taken.add(candidate);
  return candidate;
}

/** Всё, что этой функции нужно от строки шага «Обнаружены сервисы». */
export interface NamedServiceRow {
  detected: { name: string };
}

/**
 * Эффективное (после развода коллизий) имя каждой строки, в том же порядке.
 *
 * Строка 0 — собственный сервис проекта, и она СОХРАНЯЕТ своё имя: мастер
 * передаёт его в `createProject` как `primaryServiceName`, и строка в БД
 * заводится именно под ним.
 *
 * До правки A2 (живой деплой InstaSlider, 2026-09-01) строка 0 безусловно
 * становилась `app`, потому что `createProject` жёстко звал её так. Для
 * репозитория с `services[]` это давало дубль: файл объявлял `web`, деплой не
 * находил его в БД и заводил ЧЕТВЁРТУЮ строку, а `app` уносил в teardown —
 * отложенный до успеха деплоя, то есть на упавшем деплое не срабатывающий. У
 * владельца оставались четыре сервиса вместо трёх, один из них мёртвый, и
 * сдвинутый порядок строк, из-за которого платформенный адрес уезжал на чужой
 * сервис (дефект A1).
 *
 * Зависит только от порядка строк, не от `checked`, — имя не должно прыгать,
 * пока владелец снимает галочки с соседей.
 */
export function computeEffectiveServiceNames(rows: NamedServiceRow[]): string[] {
  const taken = new Set<string>();
  return rows.map((row) => ensureUniqueName(row.detected.name, taken));
}
