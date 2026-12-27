import type { Executor } from '../lib/executor/types.js';

/**
 * `nodeVersion` из `frostdeploy.json` — объявление, которое платформа НЕ
 * исполняет (ROADMAP §9.5).
 *
 * Поле есть в схеме файла, есть колонкой в `services`, доезжает до
 * `ResolvedService` и записывается на каждом деплое — и на этом всё: ни в
 * `Environment=PATH=` юнита, ни в окружение сборки оно не попадает. Проект,
 * написавший `"nodeVersion": "18"` на хосте с Node 22, получал Node 22 и ни
 * строчки об этом: деплой зелёный, healthcheck пройден, а приложение собрано и
 * запущено не на той версии, на которую его автор рассчитывал. Класс ровно тот
 * же, что у §3.38а и §3.50 — платформа ЗНАЕТ ответ и не показывает его.
 *
 * Здесь живёт минимальная честная реакция: сказать вслух. Полное управление
 * версиями рантайма (установка, выбор, изоляция) — отдельная работа, и делать
 * её походя нельзя: версия ноды на чужом сервере это общий ресурс, который
 * держит и панель, и все остальные сайты хоста.
 *
 * Три правила, зеркальные `journal-tail.ts`:
 *
 * 1. **Best-effort.** Никакой исход чтения `node -v` не имеет права изменить
 *    исход деплоя: нет ноды в PATH executor'а, отвалился SSH, вывод непонятного
 *    вида — молчим и идём дальше. Диагностика не становится причиной отказа.
 * 2. **Молчим, когда сравнивать не с чем.** Ни один сервис не объявил
 *    `nodeVersion` — команда даже не запускается (лишний раундтрип по SSH на
 *    КАЖДОМ деплое ради вопроса, который никто не задал). Не смогли прочитать
 *    системную версию — тоже молчим: «просили 18, а на сервере неизвестно что»
 *    не сообщение, а шум.
 * 3. **Одна функция на обе ветки пайплайна** (инвариант 7 карты
 *    docs/map/pipeline.md): строка обязана быть одинаковой у legacy и multi, а
 *    появляться — только на пути расхождения. Деплой без `nodeVersion` (и
 *    любой, где версии совпали) не получает ни одной новой строки, поэтому
 *    `legacy-compat.e2e.test.ts` видит прежний лог байт-в-байт.
 */

/** Сервис в том виде, в каком этот модуль его спрашивает. */
export interface NodeVersionClaim {
  name: string;
  /** Мажор из файла: '18' | '20' | '22' | '24' (схема допускает только их). */
  nodeVersion: string | null;
}

/**
 * `v22.14.0` → `22`. Отдельная функция, потому что формат вывода — единственное
 * допущение этого модуля о чужом хосте, и оно обязано быть проверяемым.
 * Всё, что не похоже на `vN…`, — `null`, то есть «не знаем» (правило 2).
 */
export function parseNodeMajor(stdout: string): string | null {
  const match = /^v?(\d+)\./.exec(stdout.trim());
  return match?.[1] ?? null;
}

/** Формат строки предупреждения — одно место на обе ветки. */
export function nodeVersionMismatchLine(
  serviceName: string,
  declared: string,
  actual: string,
): string {
  return (
    `⚠ [${serviceName}] frostdeploy.json объявляет nodeVersion "${declared}", ` +
    `а на сервере Node ${actual}. Платформа не переключает версию рантайма: ` +
    `и сборка, и сервис пойдут на Node ${actual}.`
  );
}

/**
 * Прочитать системную версию Node и сказать в лог деплоя про каждый сервис,
 * чей объявленный мажор с ней расходится.
 *
 * Никогда не бросает.
 */
export async function warnNodeVersionMismatch(
  executor: Executor,
  services: readonly NodeVersionClaim[],
  log: (line: string) => void,
): Promise<void> {
  try {
    const claims = services.filter(
      (s): s is NodeVersionClaim & { nodeVersion: string } => !!s.nodeVersion,
    );
    if (claims.length === 0) return;

    let actual: string | null;
    try {
      const result = await executor.exec('node', ['-v'], { allowNonZero: true, timeout: 15_000 });
      actual = result.exitCode === 0 ? parseNodeMajor(result.stdout) : null;
    } catch {
      actual = null;
    }
    if (actual === null) return;

    for (const claim of claims) {
      if (claim.nodeVersion !== actual) {
        log(nodeVersionMismatchLine(claim.name, claim.nodeVersion, actual));
      }
    }
  } catch {
    /* Диагностика не имеет права стать причиной отказа деплоя (правило 1). */
  }
}
