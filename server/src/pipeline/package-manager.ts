import type { Executor } from '../lib/executor/index.js';

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'none';

export interface InstallPlan {
  pm: PackageManager;
  installCmd: string | null;
  prodInstallCmd: string | null;
  /**
   * Lock-файл, по которому детерминирован результат установки — ключ кэша
   * зависимостей (dep-store.ts), путь относительно appDir.
   *
   * null, когда воспроизводимости нет: без lock-файла `npm install` при том же
   * package.json может дать разные деревья, и переиспользовать прошлое было бы
   * тихой сменой семантики — сайт бы месяцами не видел обновлений зависимостей.
   */
  lockFile: string | null;
}

/**
 * Dependency lifecycle scripts (`preinstall`/`install`/`postinstall`) execute
 * arbitrary code from the repository AND from every transitive dependency, as
 * the user running the build.
 *
 * That user is the SSH/deploy account, which holds scoped sudo — and the scope
 * cannot bound a systemd unit's *content*, so a `postinstall` could write a
 * unit with `User=root` and start it. That was the CRITICAL finding of the
 * 2026-07-30 audit, confirmed exploitable on the live host.
 *
 * Поэтому скрипты выключены для КАЖДОГО репозитория, ВСЕГДА, и включить их
 * нечем — ни из панели, ни из `frostdeploy.json`.
 *
 * До 2026-09-02 здесь висело обратное обещание: `InstallPlanOpts` с полем
 * `allowInstallScripts` и доккомментом «projects that genuinely need them opt
 * in per project». Опции этой не передавал ни один вызывающий (оба звали
 * функцию строкой-предпочтением) и передать не мог: ручки не существовало ни
 * в схеме файла, ни в БД, ни в UI. Ложное обещание в коде хуже честного
 * ограничения — читающий верит, что рубильник есть, и ищет его. Пункт C1
 * спеки `frostdeploy-issues-spec.md`. Рядом умерло поле
 * `InstallPlan.scriptsIgnored`: оно вычислялось в четырёх местах и не читалось
 * никем.
 *
 * ЧТО ЭТО НЕ ЗАЩИЩАЕТ. Границей против автора репозитория флаг не является и
 * никогда не был: `build.command` из `frostdeploy.json` выполняет произвольный
 * шелл под той же учёткой. Граница — против скриптов ТРАНЗИТИВНЫХ
 * зависимостей, которых в дереве тысячи и которых никто не читал.
 *
 * ЧТО ДЕЛАТЬ ПРОЕКТУ, КОТОРОМУ СКРИПТЫ НУЖНЫ. Позвать нужное явно из
 * `build.command` — `npm rebuild`, `prisma generate`, `playwright install`:
 * тогда это ОДНА названная команда в конфиге репозитория, а не молчаливое
 * согласие на весь граф зависимостей. Контракт для владельца —
 * `docs/FROSTDEPLOY-JSON.md`, раздел «Скрипты зависимостей не выполняются».
 * Понадобится настоящий рубильник — это тумблер в панели (решение владельца
 * платформы, а не репозитория), долг записан в `docs/superpowers/ROADMAP.md`.
 */
const IGNORE_SCRIPTS_FLAG = '--ignore-scripts';

/**
 * Отключение аудита и рекламы спонсоров — ЖИВУЧЕСТЬ деплоя, а не косметика
 * (MS-F4, живой прогон 2026-09-04).
 *
 * `npm ci` без этих флагов после установки ходит на
 * `registry.npmjs.org/-/npm/v1/security/audits/quick`. Утром 04.09 этот
 * эндпоинт перестал отвечать — и всё встало: тот же `npm ci` с
 * `--no-audit --no-fund` отрабатывал за 0.46 с, а без них не завершился и за
 * 400 с. Легло разом на трёх машинах: локальные e2e-тесты, GitHub Actions
 * (шесть тестов подряд по таймауту) и — что важнее всего — любой настоящий
 * деплой node-проекта на клиентском сервере, который висел бы до
 * BUILD_TIMEOUT_MS.
 *
 * Платформа этим отчётом НЕ ПОЛЬЗУЕТСЯ: вывод аудита никуда не разбирается и
 * ни на что не влияет — он просто печатается в лог деплоя. То есть мы отдавали
 * доступность деплоя за строчку, которую никто не читает.
 *
 * Это не отказ от проверки безопасности зависимостей: она и так не
 * выполнялась (аудит ничего не блокирует). Кому нужен реальный контроль —
 * `npm audit` в CI репозитория, где его отказ что-то значит.
 *
 * ТОЛЬКО npm. Это не осторожность, а живой отказ 2026-09-04: я добавил флаги
 * ещё и в ветку pnpm, и первый же деплой инстаслайдера — pnpm-монорепы на
 * боевом стенде — упал на установке с `ERROR Unknown options: 'audit',
 * 'fund'`. pnpm таких флагов не знает и падает на неизвестном флаге, а не
 * игнорирует его; аудита в `pnpm install` нет вовсе, так что и гасить нечего.
 * yarn berry — по той же причине.
 *
 * Юнит-тест это не поймал, потому что я записал в него ту же ошибку —
 * проверял, что pnpm ФЛАГИ ПОЛУЧАЕТ. Теперь проверяется обратное, и на живом
 * примере: pnpm-репозиторий обязан устанавливаться без единого лишнего флага.
 */
const QUIET_FLAGS = '--no-audit --no-fund';

/**
 * Pick the package manager from the lockfile actually present in the repo.
 * v1 hardcoded `npm ci`, which fails outright for pnpm/yarn repos and for
 * repos with no lockfile at all (obrazz-website).
 */
export async function detectInstallPlan(
  executor: Executor,
  appDir: string,
  preference: 'auto' | 'npm' | 'pnpm' | 'yarn' | 'none' = 'auto',
): Promise<InstallPlan> {
  const flag = ` ${IGNORE_SCRIPTS_FLAG}`;
  const quiet = ` ${QUIET_FLAGS}`;

  const none: InstallPlan = {
    pm: 'none',
    installCmd: null,
    prodInstallCmd: null,
    lockFile: null,
  };

  if (preference === 'none') return none;
  if (!(await executor.fileExists(`${appDir}/package.json`))) return none;

  const pm: PackageManager =
    preference !== 'auto'
      ? preference
      : (await executor.fileExists(`${appDir}/pnpm-lock.yaml`))
        ? 'pnpm'
        : (await executor.fileExists(`${appDir}/yarn.lock`))
          ? 'yarn'
          : (await executor.fileExists(`${appDir}/package-lock.json`))
            ? 'npm'
            : 'npm';

  switch (pm) {
    case 'pnpm':
      return {
        pm,
        installCmd: `pnpm install --frozen-lockfile${flag}`,
        prodInstallCmd: `pnpm install --frozen-lockfile --prod${flag}`,
        lockFile: (await executor.fileExists(`${appDir}/pnpm-lock.yaml`)) ? 'pnpm-lock.yaml' : null,
      };
    case 'yarn':
      // Yarn Berry has no --ignore-scripts; enableScripts is a config setting,
      // so pass it through the environment-equivalent CLI form.
      return {
        pm,
        installCmd: 'YARN_ENABLE_SCRIPTS=false yarn install --immutable',
        prodInstallCmd:
          'YARN_ENABLE_SCRIPTS=false sh -c "yarn workspaces focus --production 2>/dev/null || yarn install --immutable"',
        lockFile: (await executor.fileExists(`${appDir}/yarn.lock`)) ? 'yarn.lock' : null,
      };
    case 'npm': {
      const hasLock = await executor.fileExists(`${appDir}/package-lock.json`);
      // No lockfile → `npm ci` refuses to run; fall back to `npm install`
      return {
        pm,
        installCmd: hasLock
          ? `npm ci --include=dev${flag}${quiet}`
          : `npm install --include=dev${flag}${quiet}`,
        prodInstallCmd: hasLock
          ? `npm ci --omit=dev${flag}${quiet}`
          : `npm install --omit=dev${flag}${quiet}`,
        lockFile: hasLock ? 'package-lock.json' : null,
      };
    }
    default:
      return none;
  }
}
