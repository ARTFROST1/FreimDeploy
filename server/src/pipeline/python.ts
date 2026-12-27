import type { Executor } from '../lib/executor/index.js';

export type PyManager = 'pip' | 'uv' | 'poetry' | 'none';
export interface PyInstallPlan {
  pm: PyManager;
  installCmd: string | null;
  /**
   * Файл, по которому детерминировано окружение — ключ кэша зависимостей
   * (dep-store.ts). Заполнен только для pip: venv нерелоцируем (абсолютные пути
   * в `bin/*` и `pyvenv.cfg`), поэтому кэшируемый путь должен задаваться самой
   * команде установки — а это умеет только `pipInstallCmd`. Для uv и poetry
   * каталог окружения выбирает менеджер, и кэш пока не применяется
   * (docs/superpowers/ROADMAP.md).
   */
  lockFile: string | null;
}

/**
 * Команда, создающая venv в ЗАДАННОМ каталоге. Путь подставляется как готовый
 * шелл-фрагмент: обычный деплой передаёт `.venv`, кэш зависимостей — путь слота
 * в `shared/` (dep-store.ts).
 */
export function pipInstallCmd(venvPath: string): string {
  return `python3 -m venv ${venvPath} && ${venvPath}/bin/pip install -r requirements.txt`;
}

/** POETRY_VIRTUALENVS_IN_PROJECT=1 keeps the venv at ./.venv so the unit's PATH finds it. */
export async function detectPythonInstall(
  executor: Executor,
  appDir: string,
  prefer: 'auto' | 'pip' | 'uv' | 'poetry' | 'none',
): Promise<PyInstallPlan> {
  if (prefer === 'none') return { pm: 'none', installCmd: null, lockFile: null };

  const has = (f: string) => executor.fileExists(`${appDir}/${f}`);
  const wantUv = prefer === 'uv' || (prefer === 'auto' && (await has('uv.lock')));
  if (wantUv) return { pm: 'uv', installCmd: 'uv sync --frozen', lockFile: null };

  const wantPoetry = prefer === 'poetry' || (prefer === 'auto' && (await has('poetry.lock')));
  if (wantPoetry) {
    return {
      pm: 'poetry',
      installCmd: 'POETRY_VIRTUALENVS_IN_PROJECT=1 poetry install --no-root --only main',
      lockFile: null,
    };
  }

  const wantPip = prefer === 'pip' || (prefer === 'auto' && (await has('requirements.txt')));
  if (wantPip) {
    return {
      pm: 'pip',
      installCmd: pipInstallCmd('.venv'),
      lockFile: 'requirements.txt',
    };
  }
  return { pm: 'none', installCmd: null, lockFile: null };
}

/**
 * Preflight перед pip-установкой: есть ли на хосте venv/ensurepip вообще.
 *
 * Debian/Ubuntu ставят python3 БЕЗ модулей venv/ensurepip (они в отдельном
 * пакете python3.X-venv), и `python3 -m venv .venv` падает посреди install
 * сырым советом от CPython. Первый живой мультисервис-деплой (Les-Mubles)
 * умер именно так. Probe немутирующий и быстрый: `-I` — изолированный режим,
 * `ensurepip --version` ничего не устанавливает.
 *
 * Только для pip-пути: uv и poetry ensurepip не требуют (у них свои бинари,
 * отсутствие которых видно первой же строкой install-команды).
 */
export async function assertVenvSupport(executor: Executor): Promise<void> {
  const r = await executor.execShell('python3 -Im ensurepip --version', {
    allowNonZero: true,
    timeout: 30_000,
  });
  if (r.exitCode === 0) return;
  const pkgs = r.exitCode === 127 ? 'python3 python3-venv python3-pip' : 'python3-venv python3-pip';
  const what = r.exitCode === 127 ? 'python3' : 'python3-venv (модуль ensurepip)';
  throw new Error(
    `На сервере нет ${what} — python3 -m venv не сможет создать окружение. ` +
      `Выполните на сервере: apt install ${pkgs} — и повторите деплой.`,
  );
}

export function pythonCacheEnv(sharedDir: string): Record<string, string> {
  const cache = `${sharedDir}/.cache`;
  return {
    PIP_CACHE_DIR: `${cache}/pip`,
    UV_CACHE_DIR: `${cache}/uv`,
    POETRY_CACHE_DIR: `${cache}/poetry`,
  };
}
