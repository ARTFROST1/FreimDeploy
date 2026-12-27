import { describe, it, expect } from 'vitest';

import { computeEffectiveServiceNames, ensureUniqueName } from '../service-names';

/** Минимальная строка мастера: `computeEffectiveServiceNames` смотрит только на имя. */
const row = (name: string) => ({ detected: { name } });

describe('ensureUniqueName', () => {
  it('отдаёт имя как есть, если оно свободно, и занимает его', () => {
    const taken = new Set<string>();
    expect(ensureUniqueName('api', taken)).toBe('api');
    expect(taken.has('api')).toBe(true);
  });

  it('добавляет -2, -3 … пока имя не станет свободным', () => {
    const taken = new Set(['api', 'api-2']);
    expect(ensureUniqueName('api', taken)).toBe('api-3');
  });

  it('держится в 32 символах — это предел имени сервиса', () => {
    const long = 'a'.repeat(32);
    const result = ensureUniqueName(long, new Set([long]));
    expect(result.length).toBeLessThanOrEqual(32);
    expect(result.endsWith('-2')).toBe(true);
  });
});

describe('computeEffectiveServiceNames', () => {
  /**
   * Дефект A2 живого деплоя InstaSlider (2026-09-01). Строка 0 — собственный
   * сервис проекта, и раньше она БЕЗУСЛОВНО становилась `app`, потому что
   * `createProject` жёстко звал её так. Мастер честно показывал «переименовано
   * из «web» — имя занято», но занято оно было им же самим: файл объявлял
   * `web`, деплой заводил ВТОРУЮ строку под этим именем, а `app` оставался
   * мёртвым дублем (teardown отложен до успеха деплоя и на упавшем не срабатывал).
   */
  it('оставляет первому сервису его собственное имя из frostdeploy.json', () => {
    expect(computeEffectiveServiceNames([row('web'), row('api'), row('worker')])).toEqual([
      'web',
      'api',
      'worker',
    ]);
  });

  it('«app» первым сервисом остаётся «app» — это просто его имя', () => {
    expect(computeEffectiveServiceNames([row('app'), row('bot')])).toEqual(['app', 'bot']);
  });

  it('настоящая коллизия имён всё ещё разводится суффиксом', () => {
    expect(computeEffectiveServiceNames([row('web'), row('web'), row('web')])).toEqual([
      'web',
      'web-2',
      'web-3',
    ]);
  });

  it('второй сервис по имени «app» не отбирает имя у первого', () => {
    expect(computeEffectiveServiceNames([row('web'), row('app')])).toEqual(['web', 'app']);
  });

  it('пустой список — пустой результат', () => {
    expect(computeEffectiveServiceNames([])).toEqual([]);
  });
});
