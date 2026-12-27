/**
 * Прогрев данных «на наведении» (ускорение портала, пакет 3, 2026-08-19).
 *
 * ЗАЧЕМ. Портал не хранит контент — источник правды GitHub, и каждое холодное
 * чтение стоит round-trip до него. Клик по «Каталогу» или по строке товара
 * поэтому всегда ждал сеть. Прогрев начинает тот же самый запрос на
 * pointerenter/focus — к моменту клика ответ обычно уже в руках.
 *
 * ЧЕМ ЭТО НЕ ЯВЛЯЕТСЯ. Это НЕ кэш экрана и НЕ stale-while-revalidate:
 * владелец осознанно отказался показывать устаревшие данные. Отсюда три
 * свойства: TTL короткий (`PREFETCH_TTL_MS`), выдача ОДНОРАЗОВАЯ (забрал —
 * запись исчезла, следующий заход снова идёт в сеть), упавший прогрев
 * выбрасывается, а не залипает ошибкой.
 *
 * Чистый модуль в `lib/` — фронт-тесты не импортируют `.tsx` (react ставится
 * ПОСЛЕ шага тестов в релизном CI, см. lib/poll-backoff.ts).
 */

/** Столько живёт прогретый ответ. Секунды, а не минуты: пользователь мог
 *  навести мышь и уйти пить чай — данные к его возвращению обязаны быть
 *  свежими. */
export const PREFETCH_TTL_MS = 30_000;

/** Потолок записей: проведя мышью по списку из 300 товаров, клиент не должен
 *  копить 300 промисов. Вытесняется старейшая (Map хранит порядок вставки). */
export const MAX_PREFETCH_ENTRIES = 24;

/** Одновременных прогревов. Прогрев — не обязательство: превышение лимита
 *  просто НЕ стартует запрос (клик всё равно сработает, просто без форы), и
 *  скольжение мыши по списку не превращается в шторм запросов к GitHub и в
 *  расход сессионного rate-limit-бюджета портала. */
export const MAX_PREFETCH_IN_FLIGHT = 3;

/** Сколько мышь должна простоять на элементе, прежде чем прогрев стартует.
 *  Порог наведения (а не мгновенный запуск) — то, что отличает «прогрев» от
 *  «шторма запросов при скольжении по списку». */
export const PREFETCH_DWELL_MS = 150;

interface PrefetchEntry {
  at: number;
  promise: Promise<unknown>;
}

const store = new Map<string, PrefetchEntry>();
let inFlight = 0;

function releaseSlot(): void {
  inFlight = Math.max(0, inFlight - 1);
}

/** Начинает прогрев, если его ещё нет и есть свободный слот. Никогда не
 *  бросает и ничего не возвращает: вызывающий (обработчик наведения) не
 *  должен ни ждать, ни обрабатывать ошибку. */
export function prefetch<T>(
  key: string,
  factory: () => Promise<T>,
  now: number = Date.now(),
): void {
  const hit = store.get(key);
  if (hit) {
    if (now - hit.at < PREFETCH_TTL_MS) return;
    store.delete(key);
  }
  if (inFlight >= MAX_PREFETCH_IN_FLIGHT) return;

  let promise: Promise<T>;
  try {
    promise = factory();
  } catch {
    // Синхронный бросок фабрики — прогрева просто не случилось.
    return;
  }

  if (store.size >= MAX_PREFETCH_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  const entry: PrefetchEntry = { at: now, promise };
  store.set(key, entry);
  inFlight += 1;

  promise.then(releaseSlot, () => {
    releaseSlot();
    // Ошибку гасим ЗДЕСЬ (иначе unhandled rejection на промисе, который
    // никто не забрал) и запись выбрасываем: следующий заход должен сходить
    // в сеть заново и получить честный свежий результат/ошибку, а не
    // унаследовать прошлый сбой.
    if (store.get(key) === entry) store.delete(key);
  });
}

/** Забирает прогретый промис (одноразово) или `null`, если его нет/протух. */
export function consumePrefetched<T>(key: string, now: number = Date.now()): Promise<T> | null {
  const hit = store.get(key);
  if (!hit) return null;
  store.delete(key);
  if (now - hit.at >= PREFETCH_TTL_MS) return null;
  return hit.promise as Promise<T>;
}

/** Прогретый промис, а если его нет — обычный запрос. Единственная точка,
 *  которую зовут экраны: поведение при промахе идентично прежнему коду. */
export function prefetchedOr<T>(
  key: string,
  factory: () => Promise<T>,
  now: number = Date.now(),
): Promise<T> {
  return consumePrefetched<T>(key, now) ?? factory();
}

/** Для тестов и разлогина. */
export function clearPrefetch(): void {
  store.clear();
  inFlight = 0;
}

/** Для тестов. */
export function prefetchStats(): { size: number; inFlight: number } {
  return { size: store.size, inFlight };
}

// Ключи строятся здесь, а не на местах вызова: прогрев и потребление обязаны
// совпадать посимвольно, иначе прогрев тихо перестаёт работать.
export function catalogListKey(collection: string): string {
  return `list:${collection}`;
}

export function entryKey(collection: string, slug: string): string {
  return `entry:${collection}:${slug}`;
}

export function collectionKey(name: string): string {
  return `collection:${name}`;
}
