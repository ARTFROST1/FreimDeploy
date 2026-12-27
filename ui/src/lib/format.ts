/**
 * Форматтеры без react (ROADMAP §3.49).
 *
 * Живут отдельно от `ui/src/lib/utils.ts` потому, что тот РЕЭКСПОРТИРУЕТ `cn`
 * из `@fd/uikit`, а `@fd/uikit` — это react-пакет: любой чистый `lib/*`-модуль,
 * импортировавший отсюда одну строковую функцию, затягивал react в тест.
 * `ui/vitest.config.ts` jsdom не поднимает (инвариант 5), и цена этой связи
 * была не гипотетической: форматтер возраста пришлось продублировать прямо в
 * `ui/src/lib/dashboard-stats.ts`, потому что импортировать его было неоткуда.
 *
 * Правило простое: сюда — всё, что превращает данные в строку; в `utils.ts`
 * остаётся только `cn`.
 */

export function formatRelativeTime(date: string | Date): string {
  const now = new Date();
  const d = typeof date === 'string' ? new Date(date) : date;
  const diffMs = now.getTime() - d.getTime();
  const diffSec = Math.floor(diffMs / 1000);
  const diffMin = Math.floor(diffSec / 60);
  const diffHour = Math.floor(diffMin / 60);
  const diffDay = Math.floor(diffHour / 24);

  if (diffSec < 60) return 'только что';
  if (diffMin < 60) return `${diffMin} мин назад`;
  if (diffHour < 24) return `${diffHour} ч назад`;
  if (diffDay < 7) return `${diffDay} дн назад`;

  return d.toLocaleDateString('ru-RU', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remainSec = sec % 60;
  return `${min}m ${remainSec}s`;
}

export function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen) + '…';
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/**
 * Грубый возраст: часы и дни, без минут и без локальной даты.
 *
 * Отдельно от `formatRelativeTime` намеренно — это подпись под ЧИСЛОМ в тайле,
 * где «7 мин назад» и «21 авг, 14:03» одинаково лишни: там нужен порядок
 * величины, а не момент. Потребитель — тайл «Серверы» на Обзоре
 * (`ui/src/lib/dashboard-stats.ts`), где до §3.49 лежала своя копия: импорт
 * `utils.ts` затянул бы в его тест react.
 */
export function coarseAgeLabel(iso: string, now: number): string {
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 3_600_000) return 'только что';
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 24) return `${hours} ч назад`;
  return `${Math.floor(hours / 24)} дн назад`;
}
