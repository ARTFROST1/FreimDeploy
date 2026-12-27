import { describe, it, expect } from 'vitest';
import {
  ALWAYS_STEPS,
  MARKER_SLOTS,
  buildDeployStepStrip,
  historicalDeployStepStrip,
  type DeployEventLike,
} from '../deploy-steps';

function log(message: string): DeployEventLike {
  return { type: 'log', message, timestamp: '2026-09-02T00:00:00.000Z' };
}
function stepEvent(step: string, status: string, service?: string): DeployEventLike {
  return { type: 'step', step, status, timestamp: '2026-09-02T00:00:00.000Z', service };
}
function names(steps: { step: string }[]): string[] {
  return steps.map((s) => s.step);
}
function statusOf(steps: { step: string; status: string }[], step: string): string | undefined {
  return steps.find((s) => s.step === step)?.status;
}

/** Безымянные маркеры деплоя, дошедшего до `restart`: лог БЕЗ строки `Timings:`. */
const MARKERS_UP_TO_RESTART = [
  '==> Fetching source',
  '==> Checking out abc1234',
  '==> Installing dependencies',
  '==> Building release',
  '==> Writing environment',
  '==> Installing units & restarting',
];

/** Так строку `Timings:` пишет `logTimingSummary` (deploy-pipeline.ts). */
function timings(steps: string[], failedOn?: string): string {
  const body = steps.map((s) => `${s} 1.0s`).join(', ');
  return `Timings: ${body} (total ${steps.length}.0s)${failedOn ? `, failed on ${failedOn}` : ''}`;
}

const RAN_THROUGH_MIGRATE = ['fetch', 'checkout', 'install', 'build', 'env', 'migrate'];

describe('списки шагов', () => {
  it('ALWAYS_STEPS не содержит условных шагов', () => {
    expect(ALWAYS_STEPS).toEqual([
      'fetch',
      'checkout',
      'install',
      'build',
      'restart',
      'healthcheck',
    ]);
  });

  /**
   * Замок на калибровку маркерного фолбэка: счёт анонимных `==>` сходится
   * только на ЭТИХ семи позициях (маркер `env` занимает позицию `sync`).
   * Новый шаг в `DEPLOY_STEPS` сдвинет шкалу и переврёт старые записи в БД.
   */
  it('MARKER_SLOTS — те самые семь позиций, на которых сошёлся счёт маркеров', () => {
    expect(MARKER_SLOTS).toEqual([
      'fetch',
      'checkout',
      'install',
      'build',
      'sync',
      'restart',
      'healthcheck',
    ]);
  });
});

describe('история по именам: деплой упал на миграции', () => {
  // Ради этого случая всё и затевалось: владелец по полосе решает, не
  // осталась ли схема впереди кода (§3.7 спеки).
  const strip = historicalDeployStepStrip(
    'failed',
    [
      ...MARKERS_UP_TO_RESTART.slice(0, 5),
      '==> Running database migrations',
      timings(RAN_THROUGH_MIGRATE, 'migrate'),
    ].join('\n'),
  );

  it('красный — именно Migrate', () => {
    expect(statusOf(strip, 'migrate')).toBe('failed');
  });

  it('всё, что прошло до неё, зелёное', () => {
    expect(statusOf(strip, 'fetch')).toBe('success');
    expect(statusOf(strip, 'checkout')).toBe('success');
    expect(statusOf(strip, 'install')).toBe('success');
    expect(statusOf(strip, 'build')).toBe('success');
  });

  it('до чего не дошло — серое, а не обвинённое', () => {
    expect(statusOf(strip, 'restart')).toBe('pending');
    expect(statusOf(strip, 'healthcheck')).toBe('pending');
  });

  it('Migrate стоит перед Restart', () => {
    expect(names(strip).indexOf('migrate')).toBe(names(strip).indexOf('restart') - 1);
  });
});

describe('история по именам: прочие расклады', () => {
  it('миграция прошла, упал restart — красный именно restart', () => {
    const strip = historicalDeployStepStrip(
      'failed',
      timings([...RAN_THROUGH_MIGRATE, 'restart'], 'restart'),
    );
    expect(statusOf(strip, 'migrate')).toBe('success');
    expect(statusOf(strip, 'restart')).toBe('failed');
    expect(statusOf(strip, 'healthcheck')).toBe('pending');
  });

  it('успешный деплой без миграций: узла Migrate нет вовсе', () => {
    const strip = historicalDeployStepStrip(
      'success',
      timings(['fetch', 'checkout', 'install', 'build', 'env', 'restart', 'healthcheck', 'proxy']),
    );
    expect(names(strip)).not.toContain('migrate');
    expect(statusOf(strip, 'healthcheck')).toBe('success');
  });

  it('шаг, которого в полосе нет, зелёным её не пачкает', () => {
    const strip = historicalDeployStepStrip('success', timings(['fetch', 'proxy', 'cleanup']));
    expect(names(strip)).not.toContain('proxy');
    expect(names(strip)).not.toContain('cleanup');
  });

  it('упал шаг вне полосы (env) — красного узла нет, а не обвинён сосед', () => {
    const strip = historicalDeployStepStrip(
      'failed',
      timings(['fetch', 'checkout', 'install', 'build', 'env'], 'env'),
    );
    expect(strip.some((s) => s.status === 'failed')).toBe(false);
    expect(statusOf(strip, 'build')).toBe('success');
    expect(statusOf(strip, 'restart')).toBe('pending');
  });

  it('шага `sync` пайплайн не выполняет — по именам он и не появляется', () => {
    const strip = historicalDeployStepStrip(
      'success',
      timings(['fetch', 'checkout', 'install', 'build', 'env', 'restart', 'healthcheck']),
    );
    expect(names(strip)).not.toContain('sync');
  });

  it('витрина шаг `sync` эмитит по-настоящему — значит и показывает', () => {
    const strip = historicalDeployStepStrip(
      'success',
      timings(['fetch', 'checkout', 'install', 'build', 'sync', 'restart', 'healthcheck']),
    );
    expect(statusOf(strip, 'sync')).toBe('success');
    expect(names(strip).indexOf('sync')).toBe(names(strip).indexOf('restart') - 1);
  });
});

describe('история по маркерам: фолбэк для логов без строки Timings', () => {
  it('упавший деплой показывает красным тот шаг, на котором встал', () => {
    const strip = historicalDeployStepStrip('failed', MARKERS_UP_TO_RESTART.join('\n'));
    expect(statusOf(strip, 'restart')).toBe('failed');
    expect(statusOf(strip, 'healthcheck')).toBe('pending');
  });

  it('старые записи сохраняют прежний вид — позиция `sync` на месте', () => {
    const strip = historicalDeployStepStrip(
      'success',
      [...MARKERS_UP_TO_RESTART, '==> Health check', '==> Updating proxy config'].join('\n'),
    );
    expect(names(strip)).toEqual([...MARKER_SLOTS]);
    expect(strip.every((s) => s.status === 'success')).toBe(true);
  });

  it('идущий деплой не красит текущий шаг в «упал»', () => {
    const strip = historicalDeployStepStrip('deploying', MARKERS_UP_TO_RESTART.join('\n'));
    expect(statusOf(strip, 'restart')).toBe('running');
  });

  it('условный шаг из анонимных маркеров не выводится — гадать нечем', () => {
    const strip = historicalDeployStepStrip('failed', MARKERS_UP_TO_RESTART.join('\n'));
    expect(names(strip)).not.toContain('migrate');
  });

  it('пустой лог — всё pending', () => {
    const strip = historicalDeployStepStrip('queued', null);
    expect(strip.every((s) => s.status === 'pending')).toBe(true);
  });

  it('строки с посервисным префиксом тоже считаются маркерами', () => {
    const strip = historicalDeployStepStrip('failed', '[api] ==> Fetching source');
    expect(statusOf(strip, 'fetch')).toBe('failed');
  });
});

describe('живая полоса', () => {
  it('на пустом потоке — ровно безусловные шаги', () => {
    expect(names(buildDeployStepStrip([]))).toEqual([...ALWAYS_STEPS]);
  });

  it('раскладывает project-level события по своим узлам', () => {
    const strip = buildDeployStepStrip([
      stepEvent('build', 'success'),
      stepEvent('restart', 'failed'),
    ]);
    expect(statusOf(strip, 'build')).toBe('success');
    expect(statusOf(strip, 'restart')).toBe('failed');
    expect(statusOf(strip, 'healthcheck')).toBe('pending');
  });

  it('условный шаг появляется, как только реально эмитился', () => {
    const strip = buildDeployStepStrip([stepEvent('migrate', 'running')]);
    expect(statusOf(strip, 'migrate')).toBe('running');
    expect(names(strip).indexOf('migrate')).toBe(names(strip).indexOf('restart') - 1);
  });

  it('провал миграции виден на своём узле', () => {
    const strip = buildDeployStepStrip([
      stepEvent('build', 'success'),
      stepEvent('migrate', 'failed'),
    ]);
    expect(statusOf(strip, 'migrate')).toBe('failed');
    expect(statusOf(strip, 'restart')).toBe('pending');
  });

  it('игнорирует посервисные события (у них своя карточка)', () => {
    const strip = buildDeployStepStrip([
      stepEvent('restart', 'success', 'bot'),
      stepEvent('migrate', 'running', 'api'),
    ]);
    expect(statusOf(strip, 'restart')).toBe('pending');
    expect(names(strip)).not.toContain('migrate');
  });

  it('игнорирует шаги, которых нет в полосе (env/proxy/cleanup)', () => {
    const strip = buildDeployStepStrip([stepEvent('proxy', 'success')]);
    expect(names(strip)).toEqual([...ALWAYS_STEPS]);
  });

  it('переподключение к идущему деплою поднимает прогресс из маркеров', () => {
    const strip = buildDeployStepStrip(MARKERS_UP_TO_RESTART.map(log));
    expect(statusOf(strip, 'fetch')).toBe('success');
    expect(statusOf(strip, 'build')).toBe('success');
    expect(statusOf(strip, 'restart')).toBe('running');
    expect(statusOf(strip, 'healthcheck')).toBe('pending');
  });

  it('маркер миграции полосу не сдвигает: строка Timings называет шаги по имени', () => {
    const strip = buildDeployStepStrip(
      [
        ...MARKERS_UP_TO_RESTART.slice(0, 5),
        '==> Running database migrations',
        '==> Installing units & restarting',
        timings([...RAN_THROUGH_MIGRATE, 'restart'], 'restart'),
      ].map(log),
    );
    expect(statusOf(strip, 'migrate')).toBe('success');
    expect(statusOf(strip, 'restart')).toBe('failed');
    expect(statusOf(strip, 'healthcheck')).toBe('pending');
  });

  it('настоящее событие сильнее и лога, и строки Timings', () => {
    const strip = buildDeployStepStrip([
      log(timings(['fetch', 'checkout'], 'checkout')),
      stepEvent('checkout', 'success'),
      stepEvent('install', 'running'),
    ]);
    expect(statusOf(strip, 'checkout')).toBe('success');
    expect(statusOf(strip, 'install')).toBe('running');
  });

  it('в живой полосе позиция `sync` из анонимных маркеров не выводится', () => {
    const strip = buildDeployStepStrip(MARKERS_UP_TO_RESTART.map(log));
    expect(names(strip)).not.toContain('sync');
  });
});

/**
 * Сквозная проверка на ПОЛНОМ логе, как его пишет пайплайн: предеплойный
 * снимок, парные `==>`/`<==`, посервисные строки с префиксом `[api]` — и
 * строка `Timings:` в конце. Отдельные кейсы выше проверяют правила, этот —
 * что правила выживают на настоящем тексте.
 */
describe('сквозь настоящий лог: деплой упал на миграции', () => {
  const LOG = [
    '==> Predeploy snapshot (sites)',
    '<== Predeploy snapshot (sites): 4.1s',
    '==> Fetching source',
    'Cloning git@github.com:acme/shop.git@main…',
    '<== Fetching source: 1.2s',
    '==> Checking out abc1234',
    '<== Checking out abc1234: 0.3s',
    '==> Installing dependencies',
    '[api] install: 41.0s',
    '<== Installing dependencies: 45.0s',
    '==> Building release',
    '<== Building release: 12.0s',
    '==> Writing environment',
    '<== Writing environment: 0.1s',
    '==> Running database migrations',
    '[api] Миграции: pnpm drizzle-kit migrate',
    '[api] error: relation "orders" already exists',
    'Timings: fetch 1.2s, checkout 0.3s, install 45.0s, build 12.0s, env 0.1s, migrate 3.4s' +
      ' (total 62.0s), failed on migrate',
  ].join('\n');

  it('красный ровно один — Migrate; дальше ничего не обвинено', () => {
    const strip = historicalDeployStepStrip('failed', LOG);
    expect(strip.map((s) => `${s.step}:${s.status}`)).toEqual([
      'fetch:success',
      'checkout:success',
      'install:success',
      'build:success',
      'migrate:failed',
      'restart:pending',
      'healthcheck:pending',
    ]);
  });

  it('строки `<==` за маркеры шагов не считаются — иначе фолбэк удвоил бы счёт', () => {
    const closersOnly = LOG.split('\n').filter((l) => l.startsWith('<=='));
    const strip = historicalDeployStepStrip('failed', closersOnly.join('\n'));
    expect(strip.every((s) => s.status === 'pending')).toBe(true);
  });

  /**
   * И наоборот — почему путь по именам вообще понадобился. Тот же лог без
   * строки `Timings:` (старая запись в БД) считает СЕМЬ маркеров: лишние —
   * предеплойный снимок и сама миграция. Полоса съезжает, и упавшей выглядит
   * невиновная `healthcheck`. Именно это и чинит `logTimingSummary`.
   */
  it('без строки Timings тот же лог съезжает — замок на причину правки', () => {
    const strip = historicalDeployStepStrip(
      'failed',
      LOG.split('\n')
        .filter((l) => !l.startsWith('Timings:'))
        .join('\n'),
    );
    expect(statusOf(strip, 'healthcheck')).toBe('failed');
    expect(names(strip)).not.toContain('migrate');
  });
});
