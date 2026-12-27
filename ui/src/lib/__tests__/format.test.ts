import { describe, it, expect } from 'vitest';

import { coarseAgeLabel, formatDuration, shortSha, truncate } from '../format';

/**
 * §3.49. Тест существует не столько ради самих функций, сколько ради их
 * АДРЕСА: пока форматтеры лежали в `ui/src/lib/utils.ts` рядом с реэкспортом
 * `cn` из `@fd/uikit`, импортировать их из чистого `lib/*`-модуля значило
 * затащить react в тест (инвариант 5 — jsdom в проекте `ui` не поднимается).
 * Именно поэтому форматтер возраста был продублирован в `dashboard-stats.ts`.
 * Этот файл импортирует ТОЛЬКО `../format` — вернётся react в цепочку, и тест
 * упадёт на резолве.
 */
describe('coarseAgeLabel', () => {
  const NOW = Date.parse('2026-09-03T12:00:00.000Z');

  it('младше часа — «только что»', () => {
    expect(coarseAgeLabel('2026-09-03T11:05:00.000Z', NOW)).toBe('только что');
  });

  it('часы', () => {
    expect(coarseAgeLabel('2026-09-03T09:00:00.000Z', NOW)).toBe('3 ч назад');
  });

  it('дни', () => {
    expect(coarseAgeLabel('2026-08-30T12:00:00.000Z', NOW)).toBe('4 дн назад');
  });

  it('неразбираемая метка не даёт NaN на экране', () => {
    expect(coarseAgeLabel('не дата', NOW)).toBe('только что');
  });
});

describe('formatDuration', () => {
  it('миллисекунды, секунды, минуты', () => {
    expect(formatDuration(400)).toBe('400ms');
    expect(formatDuration(4_000)).toBe('4s');
    expect(formatDuration(125_000)).toBe('2m 5s');
  });
});

describe('truncate / shortSha', () => {
  it('обрезает только длиннее лимита', () => {
    expect(truncate('короткая', 20)).toBe('короткая');
    expect(truncate('очень длинная строка', 5)).toBe('очень…');
  });

  it('sha — семь символов', () => {
    expect(shortSha('0123456789abcdef')).toBe('0123456');
  });
});
