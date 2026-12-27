/**
 * Что сказать владельцу после кнопки «Перекатить Caddy» (ROADMAP §8.0).
 *
 * Действие идемпотентное и почти всегда безрезультатное на вид: конфиг — чистая
 * функция базы, и если сервер уже в порядке, ничего не изменится. Поэтому текст
 * обязан говорить, ЧТО произошло, а не «готово»: сколько имён обслуживает
 * сервер после применения — единственный наблюдаемый признак того, что панель
 * вообще достучалась до Caddy.
 *
 * Чистый модуль: фронт-тесты CI не могут импортировать .tsx (react не
 * установлен на этапе тестов) — конвенция domain-status.ts / domain-move.ts.
 */

export interface CaddyApplyResult {
  applied: boolean;
  /** Сколько имён обслуживает сервер после применения. Есть только при applied. */
  sites?: number;
  /** Почему не применяли (сегодня единственная причина — 'guest'). */
  reason?: string;
  message?: string;
}

export interface CaddyApplySummary {
  text: string;
  tone: 'success' | 'warning';
}

/** Русское склонение по числу — то же правило, что у портала. */
function plural(n: number, one: string, few: string, many: string): string {
  const mod100 = Math.abs(n) % 100;
  const mod10 = mod100 % 10;
  if (mod100 >= 11 && mod100 <= 14) return many;
  if (mod10 === 1) return one;
  if (mod10 >= 2 && mod10 <= 4) return few;
  return many;
}

export function summarizeCaddyApply(
  serverName: string,
  result: CaddyApplyResult,
): CaddyApplySummary {
  if (!result.applied) {
    return {
      tone: 'warning',
      text: `${serverName}: ${result.message ?? 'конфиг Caddy не применялся.'}`,
    };
  }
  const n = result.sites ?? 0;
  if (n === 0) {
    // Ноль — не ошибка и не «не сработало»: сервер без проектов держит пустой
    // набор маршрутов, и это ровно то, что база о нём говорит.
    return { tone: 'success', text: `${serverName}: конфиг Caddy применён — обслуживать нечего.` };
  }
  return {
    tone: 'success',
    text: `${serverName}: конфиг Caddy применён — ${String(n)} ${plural(n, 'имя', 'имени', 'имён')}.`,
  };
}
