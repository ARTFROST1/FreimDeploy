import { describe, it, expect } from 'vitest';
import { summarizeCaddyApply } from '../caddy-apply';

describe('summarizeCaddyApply — §8.0', () => {
  it('называет число обслуживаемых имён — иначе «готово» неотличимо от «ничего не сделали»', () => {
    expect(summarizeCaddyApply('prod-1', { applied: true, sites: 3 })).toEqual({
      tone: 'success',
      text: 'prod-1: конфиг Caddy применён — 3 имени.',
    });
  });

  it('склоняет по-русски', () => {
    expect(summarizeCaddyApply('s', { applied: true, sites: 1 }).text).toContain('1 имя');
    expect(summarizeCaddyApply('s', { applied: true, sites: 5 }).text).toContain('5 имён');
    expect(summarizeCaddyApply('s', { applied: true, sites: 11 }).text).toContain('11 имён');
    expect(summarizeCaddyApply('s', { applied: true, sites: 22 }).text).toContain('22 имени');
  });

  it('ноль имён — успех, а не ошибка: на сервере просто нет проектов', () => {
    const summary = summarizeCaddyApply('empty', { applied: true, sites: 0 });
    expect(summary.tone).toBe('success');
    expect(summary.text).toContain('обслуживать нечего');
  });

  it('guest — предупреждение с причиной от сервера, а не «применено»', () => {
    const summary = summarizeCaddyApply('legacy', {
      applied: false,
      reason: 'guest',
      message: 'Это guest-сервер: его веб-сервер ставили не мы.',
    });
    expect(summary.tone).toBe('warning');
    expect(summary.text).toContain('guest-сервер');
  });

  it('отказ без текста всё равно не выдаёт себя за успех', () => {
    expect(summarizeCaddyApply('x', { applied: false }).tone).toBe('warning');
  });
});
