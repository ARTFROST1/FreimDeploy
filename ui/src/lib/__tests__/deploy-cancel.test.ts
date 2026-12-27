import { describe, it, expect } from 'vitest';
import { canCancel } from '../deploy-cancel';
import type { DeployStep, DeployStepInfo, StepStatus } from '@fd/shared';

function step(name: DeployStep, status: StepStatus): DeployStepInfo {
  return { step: name, status };
}

const CANCELLABLE = ['queued', 'building', 'deploying'] as const;
const TERMINAL = ['success', 'failed', 'cancelled'] as const;

describe('canCancel', () => {
  it('is false when the status is unknown', () => {
    expect(canCancel(undefined, [])).toBe(false);
  });

  it.each(TERMINAL)('is false once the deploy is terminal (%s), regardless of steps', (status) => {
    expect(canCancel(status, [])).toBe(false);
    expect(canCancel(status, [step('restart', 'pending')])).toBe(false);
    expect(canCancel(status, [step('restart', 'running')])).toBe(false);
  });

  it.each(CANCELLABLE)('is true for %s with no step events reported yet', (status) => {
    expect(canCancel(status, [])).toBe(true);
  });

  it.each(CANCELLABLE)(
    'is true for %s while everything up to restart is pending or in flight',
    (status) => {
      const steps = [
        step('fetch', 'success'),
        step('checkout', 'success'),
        step('install', 'running'),
        step('build', 'pending'),
        step('env', 'pending'),
        step('restart', 'pending'),
      ];
      expect(canCancel(status, steps)).toBe(true);
    },
  );

  it.each(CANCELLABLE)('is false for %s once "restart" is running', (status) => {
    expect(canCancel(status, [step('restart', 'running')])).toBe(false);
  });

  it.each(CANCELLABLE)('is false for %s once "restart" has succeeded', (status) => {
    expect(canCancel(status, [step('restart', 'success')])).toBe(false);
  });

  // M1 (review round): the single-service STATIC branch has no `restart`
  // step — it activates inside a step literally named `activate`, which
  // isn't part of the shared DeployStep union and never survives
  // deploy-steps.ts's buildDeployStepStrip() (it only keeps ALWAYS_STEPS
  // plus conditional steps that actually fired). `healthcheck` stands in
  // for it: verified never emitted before deploy-pipeline.ts's
  // pointOfNoReturn() in ANY of the three branches (multi, single-service
  // node/python, single-service static all run env → point of no return →
  // activation → healthcheck, in that order).
  it.each(CANCELLABLE)(
    'is false for %s once "healthcheck" is running (stands in for the static branch\'s activate)',
    (status) => {
      expect(canCancel(status, [step('healthcheck', 'running')])).toBe(false);
    },
  );

  it.each(CANCELLABLE)('is false for %s once "healthcheck" has succeeded', (status) => {
    expect(canCancel(status, [step('healthcheck', 'success')])).toBe(false);
  });

  it.each(CANCELLABLE)(
    'a failed restart does not, by itself, block cancellation (only running/success do)',
    (status) => {
      expect(canCancel(status, [step('restart', 'failed')])).toBe(true);
    },
  );

  it.each(CANCELLABLE)('a failed healthcheck does not, by itself, block cancellation', (status) => {
    expect(canCancel(status, [step('healthcheck', 'failed')])).toBe(true);
  });

  it('is unaffected by unrelated steps running concurrently', () => {
    expect(canCancel('building', [step('env', 'running')])).toBe(true);
    expect(canCancel('deploying', [step('install', 'success'), step('build', 'running')])).toBe(
      true,
    );
  });

  it('one blocked step among several still hides the button', () => {
    const steps = [
      step('fetch', 'success'),
      step('checkout', 'success'),
      step('install', 'success'),
      step('build', 'success'),
      step('env', 'success'),
      step('restart', 'running'),
      step('healthcheck', 'pending'),
    ];
    expect(canCancel('deploying', steps)).toBe(false);
  });

  it('the static branch shape (healthcheck runs before restart even appears) still hides the button', () => {
    const steps = [
      step('fetch', 'success'),
      step('checkout', 'success'),
      step('install', 'success'),
      step('build', 'success'),
      step('env', 'success'),
      step('healthcheck', 'running'),
    ];
    expect(canCancel('deploying', steps)).toBe(false);
  });

  it('a skipped restart/healthcheck step does not block cancellation', () => {
    expect(canCancel('building', [step('restart', 'skipped')])).toBe(true);
    expect(canCancel('building', [step('healthcheck', 'skipped')])).toBe(true);
  });
});

/**
 * Шаг `migrate` (spec docs/superpowers/specs/2026-09-02-db-migrations-design.md
 * §3.5): точка невозврата переехала на позицию ПЕРЕД миграцией — сервер
 * отклоняет отмену, начиная с неё. Кнопка обязана пропасть до похода на
 * сервер, а не после 409.
 */
describe('canCancel: шаг миграций — за точкой невозврата', () => {
  it.each(CANCELLABLE)('is false for %s once "migrate" is running', (status) => {
    expect(canCancel(status, [{ step: 'migrate', status: 'running' }])).toBe(false);
  });

  it.each(CANCELLABLE)('is false for %s once "migrate" has succeeded', (status) => {
    expect(canCancel(status, [{ step: 'migrate', status: 'success' }])).toBe(false);
  });

  it('a failed migration does not, by itself, block cancellation', () => {
    expect(canCancel('deploying', [{ step: 'migrate', status: 'failed' }])).toBe(true);
  });

  it('проект без миграций шаг не эмитит — кнопка ведёт себя как раньше', () => {
    const steps = [
      step('fetch', 'success'),
      step('build', 'success'),
      step('env', 'success'),
      step('restart', 'pending'),
    ];
    expect(canCancel('deploying', steps)).toBe(true);
  });
});
