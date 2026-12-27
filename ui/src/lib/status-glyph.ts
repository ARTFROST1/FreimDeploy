/**
 * Форма значка статуса — отдельно от цвета (`STATUS_COLORS` в constants.ts).
 *
 * До этой правки статус кодировался одним лишь цветом: плоская точка 6×6,
 * зелёная/синяя/красная. Теперь, как в GitHub Actions, форма несёт смысл сама
 * по себе — диск с галкой, диск с крестом, вращающееся кольцо. Цвет остаётся
 * вторым каналом, но перестаёт быть единственным: дальтоник и монохромный
 * скриншот читают статус по силуэту.
 *
 * Модуль чистый и без JSX — иначе он не попадёт под `pnpm test` (конфиг ui
 * берёт только `*.test.ts`, а react в CI на этапе тестов не установлен).
 * Рисование живёт в `components/status-icon.tsx`.
 */

/** Силуэт значка. Строковых статусов больше, чем силуэтов: `deploying` и
 * `building` — один и тот же «идёт работа», `error` и `failed` — один крест. */
export type StatusGlyph =
  | 'success'
  | 'failure'
  | 'progress'
  | 'pending'
  | 'stopped'
  | 'warning'
  | 'idle';

const GLYPH_BY_STATUS: Record<string, StatusGlyph> = {
  active: 'success',
  success: 'success',
  error: 'failure',
  failed: 'failure',
  deploying: 'progress',
  building: 'progress',
  reloading: 'progress',
  activating: 'progress',
  queued: 'pending',
  warning: 'warning',
  deactivating: 'warning',
  // Осознанная остановка, не сбой: диск с косой чертой, а не крест.
  cancelled: 'stopped',
  stopped: 'stopped',
  inactive: 'stopped',
  created: 'idle',
  idle: 'idle',
  unknown: 'idle',
};

/** Силуэт для строкового статуса; неизвестный статус — нейтральное кольцо
 * (тот же фолбэк, что у цветовых карт в constants.ts). */
export function statusGlyph(status: string): StatusGlyph {
  return GLYPH_BY_STATUS[status] ?? 'idle';
}

/** Единственный анимированный силуэт — кольцо «идёт работа». */
export function isAnimatedGlyph(glyph: StatusGlyph): boolean {
  return glyph === 'progress';
}
