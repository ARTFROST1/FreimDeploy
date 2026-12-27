import { describe, it, expect } from 'vitest';
import { DEPLOY_STEPS } from '../deploy-steps.js';
import type { DeployStep } from '../../types/deployment.js';

describe('DEPLOY_STEPS', () => {
  // Шаг миграции стоит между подготовкой окружения и рестартом: миграции нужен
  // рантайм-`DATABASE_URL` (его пишет `env`), а упасть она обязана ДО того, как
  // симлинк `current` переключится на новый релиз (дизайн-спека §3.2).
  it('ставит migrate непосредственно перед restart', () => {
    expect(DEPLOY_STEPS[DEPLOY_STEPS.indexOf('restart') - 1]).toBe('migrate');
  });

  it('migrate идёт после build и до healthcheck', () => {
    const at = (s: DeployStep) => DEPLOY_STEPS.indexOf(s);
    expect(at('build')).toBeLessThan(at('migrate'));
    expect(at('migrate')).toBeLessThan(at('healthcheck'));
  });

  it('порядок массива — полный контракт сервер↔UI', () => {
    expect([...DEPLOY_STEPS]).toEqual([
      'fetch',
      'checkout',
      'install',
      'build',
      'sync',
      'migrate',
      'restart',
      'healthcheck',
    ]);
  });

  /**
   * §3.50: `sync` не эмитит ни одна ветка пайплайна — и это НЕ повод его
   * удалить. Массив работает ещё и позиционной шкалой, по которой панель
   * разбирает анонимные маркеры `==>` из уже сохранённых `deployment_logs`
   * (`MARKER_SLOTS` в `ui/src/lib/deploy-steps.ts` — этот массив без
   * `migrate`). Счёт сходится потому, что маркер шага `env` (сам `env` здесь
   * не перечислен) занимает позицию `sync`; сдвинь её — и вид каждого
   * сохранённого деплоя на живых установках изменится задним числом.
   */
  it('sync стоит между build и migrate — позиция шкалы старых логов', () => {
    const at = (s: DeployStep) => DEPLOY_STEPS.indexOf(s);
    expect(at('sync')).toBe(at('build') + 1);
    expect(at('sync')).toBe(at('migrate') - 1);
    // `env` намеренно НЕ в списке: его анонимный маркер и занимает слот `sync`.
    expect(DEPLOY_STEPS).not.toContain('env');
  });

  it('каждое значение массива — валидный DeployStep, дублей нет', () => {
    const steps: readonly DeployStep[] = DEPLOY_STEPS;
    expect(new Set(steps).size).toBe(steps.length);
  });
});
