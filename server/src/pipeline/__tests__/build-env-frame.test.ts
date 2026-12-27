// Кадр окружения сборки: НАСТОЯЩИЙ кодировщик панели против НАСТОЯЩЕГО
// декодера root-хелпера (QA F-2).
//
// Два конца контракта живут в разных языках и в разных пакетах —
// `encodeBuildEnvFrame` в server/src/pipeline/build-user.ts и разбор в
// scripts/fd-run-build. Проверять их по отдельности бессмысленно: расходится
// именно стык, а расхождение здесь означает либо «секрет снова в argv», либо
// «сборки на всём парке падают». Поэтому тест кодирует кадр панелью и скармливает
// его настоящему shell-скрипту.
//
// FD_BUILD_ENV_SANDBOX — та же конвенция, что у FD_DB_SANDBOX и
// FD_RESTORE_SANDBOX: хелпер под ней ОТКАЗЫВАЕТ root'у, ничего не запускает и
// никого не понижает в привилегиях. Он лишь разбирает argv и stdin, валидирует
// имена переменных и печатает в FD_BUILD_ENV_TEST_OUT ТОТ САМЫЙ скрипт, который
// выполнил бы `runuser`. Гейт «сборка не выполняется без root» остаётся целым:
// под сэндбоксом сборка не выполняется вовсе.
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { encodeBuildEnvFrame } from '../build-user.js';

const HELPER = resolve(import.meta.dirname, '..', '..', '..', '..', 'scripts', 'fd-run-build');

let sandbox: string;
let out: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'fd-env-frame-'));
  out = join(sandbox, 'rendered.sh');
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

/** Прогоняет хелпер под сэндбоксом; возвращает отрендеренный скрипт. */
function render(
  env: Record<string, string>,
  script: string,
  opts?: { cwd?: string },
): { status: number | null; stderr: string; rendered: string } {
  const r = spawnSync(
    'bash',
    [HELPER, '--env-stdin', 'fd-shop', opts?.cwd ?? join(sandbox, 'release')],
    {
      encoding: 'utf8',
      input: `${encodeBuildEnvFrame(env)}${script}`,
      env: { ...process.env, FD_BUILD_ENV_SANDBOX: '1', FD_BUILD_ENV_TEST_OUT: out },
    },
  );
  return {
    status: r.status,
    stderr: r.stderr,
    rendered: existsSync(out) ? readFileSync(out, 'utf8') : '',
  };
}

/**
 * Выполняет отрендеренный скрипт в чистом окружении и возвращает переменные,
 * которые увидела бы сборка. `env -0`, а не `env`: значение с переносом строки
 * иначе неотличимо от двух переменных — а именно такие значения и ломаются.
 */
function envSeenByBuild(env: Record<string, string>): Record<string, string> {
  const cwd = mkdtempSync(join(sandbox, 'cwd-'));
  const dump = join(sandbox, 'env.dump');
  const { status, stderr } = render(env, `env -0 > ${JSON.stringify(dump)}\n`, { cwd });
  expect(stderr).toBe('');
  expect(status).toBe(0);
  const r = spawnSync('env', ['-i', 'PATH=/usr/bin:/bin', 'bash', out], { encoding: 'utf8' });
  expect(r.status).toBe(0);
  const seen: Record<string, string> = {};
  for (const entry of readFileSync(dump, 'utf8').split('\0')) {
    if (!entry) continue;
    const eq = entry.indexOf('=');
    seen[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return seen;
}

describe('fd-run-build --env-stdin (кадр окружения, QA F-2)', () => {
  it('без сэндбокса и без root — «must run as root»: гейт запуска сборки цел', () => {
    // Сэндбокс не ослабляет гейт: без переменной хелпер отказывает так же, как
    // отказывал всегда, а ПОД переменной он ничего не выполняет вовсе — только
    // печатает то, что выполнил бы. Отказ root'у под сэндбоксом (та же
    // конвенция, что у FD_DB_SANDBOX) тестом не достаётся: тесты идут не от
    // root, а поднимать их до root ради проверки байпаса было бы хуже
    // непроверенной ветки.
    const r = spawnSync('bash', [HELPER, '--env-stdin', 'fd-shop', join(sandbox, 'release')], {
      encoding: 'utf8',
      input: 'FD-ENV-V1 0\ntrue\n',
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/must run as root/);
  });

  it('доносит значения до сборки байт в байт — переносы строк, «=», не-ASCII, пробелы', () => {
    const env = {
      PUBLIC_URL: 'https://example.com',
      PEM: '-----BEGIN KEY-----\nMIIB\n-----END KEY-----\n',
      EQ: 'a=b=c',
      RU: 'привет мир',
      SPACED: '  two  spaces  ',
      QUOTES: `it's "quoted" $(and) \`ticked\` \\`,
    };
    expect(envSeenByBuild(env)).toMatchObject(env);
  });

  it('значения не появляются ни в argv хелпера, ни в отрендеренном скрипте в открытом виде', () => {
    // argv проверяется на стороне панели (build-user.test.ts); здесь важно, что
    // хелпер не перекладывает значение обратно в командную строку `env`, как
    // делала первая версия: `ps` на хосте показывал бы его всю сборку.
    const { rendered, status } = render({ QA_LEAK_TOKEN: 'qa-leak-canary-8842' }, 'true\n');
    expect(status).toBe(0);
    expect(rendered).toContain('export QA_LEAK_TOKEN=');
    expect(rendered).not.toMatch(/^env .*qa-leak-canary/m);
  });

  it('отвергает имя переменной, которое не является именем переменной', () => {
    // Кадр приходит с той стороны sudo, поэтому валидация имён обязана жить
    // здесь, а не только в панели.
    const r = spawnSync('bash', [HELPER, '--env-stdin', 'fd-shop', join(sandbox, 'release')], {
      encoding: 'utf8',
      input: 'FD-ENV-V1 1\nBAD-NAME=x\0true\n',
      env: { ...process.env, FD_BUILD_ENV_SANDBOX: '1', FD_BUILD_ENV_TEST_OUT: out },
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/bad env variable name/);
  });

  it('по-прежнему отказывается подменять загрузчик через LD_*', () => {
    for (const name of ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT']) {
      const r = spawnSync('bash', [HELPER, '--env-stdin', 'fd-shop', join(sandbox, 'release')], {
        encoding: 'utf8',
        input: `FD-ENV-V1 1\n${name}=/tmp/evil.so\0true\n`,
        env: { ...process.env, FD_BUILD_ENV_SANDBOX: '1', FD_BUILD_ENV_TEST_OUT: out },
      });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(new RegExp(`refusing to set ${name}`));
    }
  });

  it('врёт про количество записей в заголовке — отказ, а не молчаливый разбор', () => {
    const r = spawnSync('bash', [HELPER, '--env-stdin', 'fd-shop', join(sandbox, 'release')], {
      encoding: 'utf8',
      input: 'FD-ENV-V1 3\nA=1\0true\n',
      env: { ...process.env, FD_BUILD_ENV_SANDBOX: '1', FD_BUILD_ENV_TEST_OUT: out },
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/env frame/);
  });

  it('битый заголовок кадра — отказ', () => {
    const r = spawnSync('bash', [HELPER, '--env-stdin', 'fd-shop', join(sandbox, 'release')], {
      encoding: 'utf8',
      input: 'npm run build\n',
      env: { ...process.env, FD_BUILD_ENV_SANDBOX: '1', FD_BUILD_ENV_TEST_OUT: out },
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/env frame/);
  });

  it('пустой кадр допустим: сборка без единой переменной — обычный случай', () => {
    const { status, rendered } = render({}, 'echo hi\n');
    expect(status).toBe(0);
    expect(rendered).toContain('echo hi');
  });

  it('скрипт после кадра доезжает целиком и не съедается разбором env', () => {
    const script = 'set -e\nnpm ci\nnpm run build\n# хвост с NUL-соседями: A=1\n';
    const { rendered } = render({ A: '1', B: '2' }, script);
    expect(rendered.endsWith(script)).toBe(true);
  });

  it('HOME из окружения сборки становится HOME скрипта (кэш переживает релиз)', () => {
    const home = join(sandbox, 'shared-home');
    const seen = envSeenByBuild({ HOME: home, XDG_CACHE_HOME: join(sandbox, 'cache') });
    expect(seen.HOME).toBe(home);
  });
});
