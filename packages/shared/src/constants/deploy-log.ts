/**
 * Разметка блоков внутри `deployment_logs` — один источник правды на обе
 * стороны: пайплайн эти строки ПИШЕТ (`server/src/pipeline/journal-tail.ts`),
 * панель их ЧИТАЕТ, разбирая сохранённый лог по источникам
 * (`ui/src/lib/deploy-log-sources.ts`).
 *
 * Живёт в `@fd/shared`, а не в одном из двух пакетов, ровно по той же причине,
 * по которой здесь живут имена шагов деплоя: разъехавшись, обе половины молча
 * перестанут узнавать друг друга — сервер продолжит писать блок, а вкладка
 * «Приложение» покажет пустоту, и никто об этом не узнает.
 */

/** Сколько строк журнала юнита дотягивается в лог деплоя при провале health-check. */
export const JOURNAL_TAIL_LINES = 50;

/** Начало блока «хвост journalctl». Совпадение проверяется по ПРЕФИКСУ. */
export const JOURNAL_TAIL_HEADER_PREFIX = '── journalctl -u ';

/** Конец блока. Тоже по префиксу — за ним следует имя юнита. */
export const JOURNAL_TAIL_FOOTER_PREFIX = '── конец журнала ';

export function journalTailHeader(unit: string, lines: number): string {
  return `${JOURNAL_TAIL_HEADER_PREFIX}${unit} — последние ${lines} строк ──`;
}

export function journalTailFooter(unit: string): string {
  return `${JOURNAL_TAIL_FOOTER_PREFIX}${unit} ──`;
}
