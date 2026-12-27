import { describe, it, expect } from 'vitest';

import { detectInstallPlan } from '../package-manager.js';
import type { Executor } from '../../lib/executor/index.js';

/**
 * Дерево репозитория глазами панели: `detectInstallPlan` спрашивает только
 * `fileExists`, поэтому больше исполнителю тут делать нечего.
 */
function treeWith(...files: string[]): Executor {
  const present = new Set(files.map((f) => `/app/${f}`));
  return {
    fileExists: (path: string) => Promise.resolve(present.has(path)),
  } as unknown as Executor;
}

/**
 * Скрипты жизненного цикла зависимостей (`preinstall`/`install`/`postinstall`)
 * выполняют произвольный код КАЖДОЙ транзитивной зависимости под учёткой
 * сборщика. Они выключены для всех репозиториев, всегда, и выключить это
 * нечем — до 2026-09-02 в коде висело обратное обещание
 * (`InstallPlanOpts.allowInstallScripts`), которое ни один вызывающий не
 * передавал и передать не мог. Пункт C1 спеки `frostdeploy-issues-spec.md`.
 *
 * Своего юнит-теста у функции не было вовсе — инвариант держался только
 * косвенно, через e2e пайплайна.
 */
describe('detectInstallPlan — скрипты зависимостей выключены всегда', () => {
  it('npm с lock-файлом: --ignore-scripts и в dev-, и в prod-команде', async () => {
    const plan = await detectInstallPlan(treeWith('package.json', 'package-lock.json'), '/app');

    expect(plan.pm).toBe('npm');
    expect(plan.installCmd).toBe('npm ci --include=dev --ignore-scripts --no-audit --no-fund');
    expect(plan.prodInstallCmd).toBe('npm ci --omit=dev --ignore-scripts --no-audit --no-fund');
    expect(plan.lockFile).toBe('package-lock.json');
  });

  it('npm без lock-файла: npm install вместо ci, флаг на месте', async () => {
    const plan = await detectInstallPlan(treeWith('package.json'), '/app');

    expect(plan.installCmd).toBe('npm install --include=dev --ignore-scripts --no-audit --no-fund');
    expect(plan.prodInstallCmd).toBe(
      'npm install --omit=dev --ignore-scripts --no-audit --no-fund',
    );
    // Без lock-файла результат установки не воспроизводим — кэшировать нечего.
    expect(plan.lockFile).toBeNull();
  });

  it('pnpm: --ignore-scripts к frozen-lockfile', async () => {
    const plan = await detectInstallPlan(treeWith('package.json', 'pnpm-lock.yaml'), '/app');

    expect(plan.pm).toBe('pnpm');
    expect(plan.installCmd).toBe('pnpm install --frozen-lockfile --ignore-scripts');
    expect(plan.prodInstallCmd).toBe('pnpm install --frozen-lockfile --prod --ignore-scripts');
  });

  it('yarn: у Berry нет --ignore-scripts, поэтому YARN_ENABLE_SCRIPTS=false', async () => {
    const plan = await detectInstallPlan(treeWith('package.json', 'yarn.lock'), '/app');

    expect(plan.pm).toBe('yarn');
    expect(plan.installCmd).toBe('YARN_ENABLE_SCRIPTS=false yarn install --immutable');
    expect(plan.prodInstallCmd).toContain('YARN_ENABLE_SCRIPTS=false');
  });

  it('install: none и репозиторий без package.json — ставить нечего', async () => {
    const nothing = await detectInstallPlan(treeWith('package.json'), '/app', 'none');
    expect(nothing).toMatchObject({ pm: 'none', installCmd: null, prodInstallCmd: null });

    const noManifest = await detectInstallPlan(treeWith(), '/app');
    expect(noManifest).toMatchObject({ pm: 'none', installCmd: null });
  });

  /**
   * Замок на форму плана. `scriptsIgnored` вычислялся в четырёх местах и не
   * читался НИКЕМ — вторая половина того же ложного обещания: поле выглядело
   * как ответ на вопрос «а выключены ли скрипты», хотя ответ на него всегда
   * один. Появится снова вычисляемое-но-нечитаемое поле — тест это заметит.
   */
  it('план не несёт полей, которых никто не читает', async () => {
    const plan = await detectInstallPlan(treeWith('package.json', 'package-lock.json'), '/app');

    expect(Object.keys(plan).sort()).toEqual(['installCmd', 'lockFile', 'pm', 'prodInstallCmd']);
  });
});

/**
 * MS-F4, живой прогон 2026-09-04. `npm ci` без `--no-audit` после установки
 * идёт на эндпоинт аудита npm. Утром он перестал отвечать — и встали разом
 * локальные e2e, GitHub Actions (шесть тестов по таймауту) и любой настоящий
 * деплой node-проекта, который висел бы до BUILD_TIMEOUT_MS. Замер в тот
 * момент: с флагами 0.46 с, без них — не завершилось за 400 с.
 *
 * Отчёт аудита платформа не разбирает и ни на что не влияет: он просто
 * печатается в лог. То есть доступность деплоя была отдана за строчку,
 * которую никто не читает.
 */
describe('detectInstallPlan — деплой не зависит от эндпоинта аудита npm (MS-F4)', () => {
  it('npm с lock-файлом: обе команды несут --no-audit и --no-fund', async () => {
    const plan = await detectInstallPlan(treeWith('package.json', 'package-lock.json'), '/app');
    for (const cmd of [plan.installCmd, plan.prodInstallCmd]) {
      expect(cmd).toContain('--no-audit');
      expect(cmd).toContain('--no-fund');
    }
  });

  it('npm без lock-файла — тоже', async () => {
    const plan = await detectInstallPlan(treeWith('package.json'), '/app');
    expect(plan.installCmd).toContain('--no-audit');
    expect(plan.prodInstallCmd).toContain('--no-audit');
  });

  /**
   * Живой отказ 2026-09-04 на БОЕВОМ стенде. Флаги npm я добавил заодно и в
   * ветку pnpm — и первый же деплой инстаслайдера (pnpm-монорепа из трёх
   * сервисов) упал на установке: `ERROR Unknown options: 'audit', 'fund'`.
   * pnpm неизвестный флаг не игнорирует, а падает; аудита в его `install` нет
   * вовсе, так что и гасить было нечего.
   *
   * Первая версия этого блока проверяла ОБРАТНОЕ — что pnpm флаги получает, —
   * то есть замок был написан вокруг самой ошибки и потому её пропустил.
   * Отсюда форма проверки: не «содержит ли нужное», а «не содержит ли
   * чужого».
   */
  it.each(['pnpm-lock.yaml', 'yarn.lock'])(
    'НЕ-npm (%s) не получает флагов, которых его менеджер не знает',
    async (lock) => {
      const plan = await detectInstallPlan(treeWith('package.json', lock), '/app');
      for (const cmd of [plan.installCmd, plan.prodInstallCmd]) {
        expect(cmd).not.toContain('--no-audit');
        expect(cmd).not.toContain('--no-fund');
      }
    },
  );

  it('команда pnpm остаётся ровно такой, какую pnpm понимает', async () => {
    const plan = await detectInstallPlan(treeWith('package.json', 'pnpm-lock.yaml'), '/app');
    expect(plan.installCmd).toBe('pnpm install --frozen-lockfile --ignore-scripts');
  });
});
