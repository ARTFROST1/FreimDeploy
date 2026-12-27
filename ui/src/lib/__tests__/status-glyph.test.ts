import { describe, it, expect } from 'vitest';
import { statusGlyph, isAnimatedGlyph } from '../status-glyph';
import { STATUS_COLORS } from '../constants';

describe('statusGlyph', () => {
  it('gives success and failure their own distinct silhouettes', () => {
    expect(statusGlyph('success')).toBe('success');
    expect(statusGlyph('active')).toBe('success');
    expect(statusGlyph('failed')).toBe('failure');
    expect(statusGlyph('error')).toBe('failure');
  });

  it('treats every in-progress status as the same spinning ring', () => {
    for (const status of ['deploying', 'building', 'reloading', 'activating']) {
      expect(statusGlyph(status)).toBe('progress');
      expect(isAnimatedGlyph(statusGlyph(status))).toBe(true);
    }
  });

  it('separates queued from in-progress: the ring is still, work has not started', () => {
    expect(statusGlyph('queued')).toBe('pending');
    expect(isAnimatedGlyph('pending')).toBe(false);
  });

  it('reads a deliberate stop as a stop, not a failure', () => {
    // Отменённый деплой и остановленный сервис — не ошибка: диск с косой
    // чертой, а не крест. Цвет у них тоже серый (`STATUS_COLORS.cancelled`),
    // так что и силуэт, и цвет говорят одно и то же.
    expect(statusGlyph('cancelled')).toBe('stopped');
    expect(statusGlyph('stopped')).toBe('stopped');
    expect(statusGlyph('inactive')).toBe('stopped');
  });

  it('falls back to the neutral ring for an unknown status', () => {
    expect(statusGlyph('нечто-небывалое')).toBe('idle');
    expect(statusGlyph('')).toBe('idle');
    expect(isAnimatedGlyph('idle')).toBe(false);
  });

  it('covers every status the colour maps know', () => {
    // Цвет и форма — два канала одного статуса; если в `STATUS_COLORS`
    // появится ключ без силуэта, он тихо получит нейтральное кольцо и
    // перестанет отличаться от «простоя». Ловим это здесь.
    for (const status of Object.keys(STATUS_COLORS)) {
      const glyph = statusGlyph(status);
      const isIdleStatus = status === 'idle' || status === 'created';
      expect(glyph === 'idle', `статус «${status}» остался без силуэта`).toBe(isIdleStatus);
    }
  });
});
