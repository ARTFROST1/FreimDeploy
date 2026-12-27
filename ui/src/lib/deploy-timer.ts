/**
 * Живой таймер деплой-консоли: сколько идёт деплой ПРЯМО СЕЙЧАС.
 *
 * Считать это как `Date.now() - startedAt` нельзя, хотя соблазн велик: `Date.now()`
 * — часы браузера, а `startedAt` пишет control-plane своими
 * (`server/src/pipeline/deploy-pipeline.ts`). На панели с неотсинхронизированными
 * часами (Debian 12 без systemd-timesyncd — ровно то, что нашлось на живом
 * хосте: 109 с отставания за три недели аптайма) разница часов целиком попадала
 * в таймер. Он открывался сразу с «1m 49s», держал этот сдвиг весь деплой — а по
 * завершении схлопывался до серверной `durationMs`, потому что ТА посчитана
 * двумя `Date.now()` на одной машине и потому верна.
 *
 * Поэтому обе разности берутся внутри одних часов и складываются:
 *   (последнее серверное событие − старт)   ← обе метки серверные
 * + (сейчас − приход этого события)         ← обе метки браузерные
 * Расхождение часов сокращается и в ответ не входит вовсе.
 *
 * Часы всё равно надо чинить (harden-host.sh, секция 3c) — от их сдвига зависят
 * TOTP-окно, расписание бэкапов и метки в логах. Это здесь — чтобы таймер не
 * врал ещё и на чужой панели, до которой мы не дотянемся.
 */
export interface ServerClockAnchor {
  /** Метка времени последнего пришедшего SSE-события — часы сервера. */
  serverIso: string;
  /** `Date.now()` в момент, когда это событие пришло — часы браузера. */
  clientMs: number;
}

export function deployElapsedMs(
  startIso: string | null | undefined,
  anchor: ServerClockAnchor | null,
  clientNowMs: number,
): number | null {
  if (!startIso) return null;
  const start = Date.parse(startIso);
  if (Number.isNaN(start)) return null;

  // Якоря ещё нет (поток не отдал ни одного события) — считаем по часам
  // браузера, как раньше. Хуже сдвига часов только пустая шапка.
  if (!anchor) return Math.max(0, clientNowMs - start);
  const server = Date.parse(anchor.serverIso);
  if (Number.isNaN(server)) return Math.max(0, clientNowMs - start);

  return Math.max(0, server - start + (clientNowMs - anchor.clientMs));
}

/**
 * Метки времени берутся из СЫРЫХ SSE-событий, а не из разобранных строк лога:
 * `parseHistoricalLogs` в deploy-console проставляет им браузерное `new Date()`,
 * и такой «якорь» вернул бы нас ровно к смешиванию часов, от которого этот
 * модуль и защищает.
 */
type Timestamped = { timestamp?: unknown; [key: string]: unknown };

const isoOf = (event: Timestamped | undefined): string | null =>
  typeof event?.timestamp === 'string' ? event.timestamp : null;

/** Свежайшая серверная метка в потоке — якорь. */
export function latestServerTimestamp(events: ReadonlyArray<Timestamped>): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const iso = isoOf(events[i]);
    if (iso) return iso;
  }
  return null;
}

/** Первая серверная метка — фолбэк точки отсчёта там, где `startedAt` не загружен. */
export function firstServerTimestamp(events: ReadonlyArray<Timestamped>): string | null {
  for (const event of events) {
    const iso = isoOf(event);
    if (iso) return iso;
  }
  return null;
}
