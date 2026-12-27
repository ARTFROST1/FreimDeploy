import { JOURNAL_TAIL_LINES, journalTailHeader, journalTailFooter } from '@fd/shared';
import { redactSecretsInText } from '../lib/secret-patterns.js';
import type { Executor } from '../lib/executor/types.js';

/**
 * Хвост журнала systemd-юнита — в лог деплоя (ROADMAP §3.38а).
 *
 * Живой отказ 30.08.2026. Первый деплой FNO упал так: в консоли деплоя стояла
 * ЕДИНСТВЕННАЯ строка
 *
 *     ERROR: [app] Health check failed on :4300/ after 5 attempts
 *
 * и больше ничего. Настоящая причина — `Error: ENOENT … mkdir
 * '…/website/data/drafts'` (пустой `LEAD_DATA_DIR`, запись внутрь релиза,
 * который под systemd-песочницей только для чтения) — была видна ТОЛЬКО в
 * `journalctl -u fd-<проект>` по SSH. То есть в штатном сценарии продукта
 * («владелец панели не ходит на сервер») падение деплоя нечитаемо: платформа
 * знает, что процесс не поднялся, и не показывает того, что он сам про это
 * написал. А написал он почти всегда: приложение печатает исключение перед
 * смертью, systemd это ловит, journald хранит.
 *
 * Три правила, на которых эта функция держится:
 *
 * 1. **Best-effort и только best-effort.** Ни один исход чтения журнала не
 *    имеет права изменить исход деплоя. Нет systemd (guest-сервер), нет прав
 *    на журнал, нет самого `journalctl`, отвалился SSH, бросил сам приёмник
 *    лога — всё это одна строка в логе, а не второй отказ поверх первого.
 *    Деплой в этот момент УЖЕ падает: превратить диагностику в новую причину
 *    падения значило бы заменить понятную ошибку непонятной.
 * 2. **Чужой вывод — недоверенный.** Это stdout произвольного приложения, а
 *    не панельная строка: в нём может быть что угодно, включая секреты (одна
 *    из типовых причин крэша — «приложение упало и напечатало конфиг»).
 *    Поэтому здесь применяется тот же `redactSecretsInText`, что и в
 *    `deploy-logs.ts`. Явно, а не в расчёте на sink: `appendDeployLog`
 *    редактирует то, что уезжает в БД, но `onLog` пайплайна отдаёт в SSE
 *    строку ДО этого — живая консоль увидела бы неотредактированное.
 * 3. **Читать ДО отката.** `rollbackAll`/`rollbackToPrevious` перезапускает
 *    юниты прошлого релиза: после отката хвост журнала — это уже записи
 *    восстановленного процесса, а не того, который не поднялся.
 *
 * Окно — `-n 50`, а не `--since <метка>`. Метка времени у `--since`
 * интерпретируется в локальной зоне ЧУЖОГО сервера, а панель считает свои
 * тайминги у себя: расхождение часов (обычное дело на VDS) молча отдало бы
 * пустой хвост именно тогда, когда он нужен. Последние 50 строк отвечают на
 * тот же вопрос без единого допущения о часах: у падающего процесса это его
 * предсмертный вывод, у крэшлупа — вывод последней попытки.
 */

/**
 * Имя юнита в argv. `executor.exec` — argv-стиль, шелла нет, так что
 * метасимволы здесь не опасны; опасен ДЕФИС В НАЧАЛЕ — такой аргумент
 * journalctl прочитает как свой флаг. Проверка отсекает и это, и всё, что не
 * похоже на имя юнита вообще.
 */
const UNIT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9@._-]{0,127}$/;

interface JournalTailResult {
  /** Строки журнала (уже отредактированные). Пусто — журнал есть, но пуст. */
  lines: string[];
  /** Причина, по которой журнал прочитать не удалось. */
  unavailable?: string;
}

/** journald на пустой юнит отвечает вот такой служебной строкой. */
const NO_ENTRIES_RE = /^-- No entries --$/;

export async function readUnitJournalTail(
  executor: Executor,
  unit: string,
  lines = JOURNAL_TAIL_LINES,
): Promise<JournalTailResult> {
  let result;
  try {
    result = await executor.exec(
      'journalctl',
      ['-u', unit, '-n', String(lines), '--no-pager', '--output=short'],
      { allowNonZero: true, timeout: 15_000 },
    );
  } catch (err) {
    return { lines: [], unavailable: err instanceof Error ? err.message : String(err) };
  }

  if (result.exitCode !== 0) {
    const why = (result.stderr || result.stdout || `код ${result.exitCode}`).trim();
    return { lines: [], unavailable: why.split('\n')[0] ?? `код ${result.exitCode}` };
  }

  const out = result.stdout
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.length > 0 && !NO_ENTRIES_RE.test(l))
    .map((l) => redactSecretsInText(l));
  return { lines: out };
}

/**
 * Обёртка «прочитать и положить в лог деплоя». Отдельная от `readUnitJournalTail`
 * потому, что вызывающих двое — legacy- и мультисервисная ветки пайплайна, — и
 * строки они обязаны писать ОДИНАКОВЫЕ (инвариант 7 карты пайплайна). Одна
 * функция на обе ветки — единственный способ этого не нарушить.
 *
 * Никогда не бросает.
 */
export async function logUnitJournalTail(
  executor: Executor,
  unit: string,
  log: (line: string) => void,
  lines = JOURNAL_TAIL_LINES,
): Promise<void> {
  try {
    if (!UNIT_NAME_RE.test(unit)) return;
    const { lines: tail, unavailable } = await readUnitJournalTail(executor, unit, lines);
    if (unavailable !== undefined) {
      log(`Журнал юнита ${unit} недоступен: ${unavailable}`);
      return;
    }
    if (tail.length === 0) {
      log(`Журнал юнита ${unit} пуст — systemd не получил от него ни строки`);
      return;
    }
    log(journalTailHeader(unit, lines));
    for (const line of tail) log(line);
    log(journalTailFooter(unit));
  } catch {
    /* Диагностика не имеет права стать второй причиной отказа (правило 1). */
  }
}
