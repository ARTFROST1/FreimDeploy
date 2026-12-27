// Гейт shellcheck из `.github/workflows/release.yml` (ROADMAP §3.36,
// release-dist.md инвариант 11).
//
// Зачем файл существует. Гейт живёт в CI, то есть узнать о замечании можно
// было только на релизе — а падение линтера ПОСЛЕ шага «Resolve version»
// оставляет в репозитории запушенный тег без релиза. Здесь тот же самый список
// файлов собирается тем же правилом и прогоняется тем же линтером локально,
// внутри `pnpm test`. Плюс три свойства самого шага, каждое из которых
// ломается «безобидной» правкой workflow: прибитая версия, невзятый порог
// severity и невзятый в хардкод список файлов.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, lstatSync, openSync, readSync, closeSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const workflow = readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');

/** Версия, прибитая в самом workflow, — единственный источник правды. */
const PINNED_VERSION = (() => {
  const m = workflow.match(/SHELLCHECK_VERSION:\s*'([^']+)'/);
  if (!m) throw new Error('SHELLCHECK_VERSION не найден в release.yml');
  return m[1];
})();

/** Область шага: аргументы `git ls-files …` внутри него. */
const gateScope = (() => {
  const m = workflow.match(/git ls-files ([a-z build]+)\)/);
  if (!m) throw new Error('`git ls-files …` не найден в шаге shellcheck');
  return m[1].trim().split(/\s+/);
})();

function gitLsFiles(scope: string[]): string[] {
  const r = spawnSync('git', ['ls-files', ...scope], { cwd: ROOT, encoding: 'utf8' });
  return (r.stdout ?? '').split('\n').filter(Boolean);
}

function firstLine(file: string): string {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(256);
    const n = readSync(fd, buf, 0, 256, 0);
    return buf.subarray(0, n).toString('utf8').split('\n')[0] ?? '';
  } finally {
    closeSync(fd);
  }
}

/** То же правило отбора, что и в шаге: .sh или shebang шелла, симлинки мимо. */
function shellFiles(scope: string[]): string[] {
  return gitLsFiles(scope).filter((rel) => {
    const abs = path.join(ROOT, rel);
    if (lstatSync(abs).isSymbolicLink()) return false;
    if (rel.endsWith('.sh')) return true;
    return /^#!.*\b(bash|sh)\b/.test(firstLine(abs));
  });
}

const localVersion = (() => {
  const r = spawnSync('shellcheck', ['--version'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  return (r.stdout ?? '').match(/^version:\s*(\S+)/m)?.[1] ?? null;
})();

describe('shellcheck-гейт release.yml — свойства шага', () => {
  it('версия линтера прибита, а не берётся из образа раннера', () => {
    expect(PINNED_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    // Скачивается ровно она, а не «последняя».
    expect(workflow).toContain('shellcheck-v${SHELLCHECK_VERSION}.linux.x86_64.tar.xz');
  });

  it('порог severity не поднят — SC2006 и SC1003 уровня note обязаны падать', () => {
    const step = workflow.slice(workflow.indexOf('- name: Shellcheck'));
    expect(step.slice(0, step.indexOf('- name: ', 10))).not.toMatch(/--severity/);
  });

  it('список файлов берётся из git, а не хардкодится', () => {
    expect(workflow).toMatch(/git ls-files /);
  });

  // §3.36-остаток: `build/**` собирает тарбол, который root распаковывает на
  // чужих серверах. Его исключение из гейта было временным — из-за
  // `build/vendor-pins.sh` (sourced-фрагмент без shebang'а).
  it('область — и scripts/**, и build/**', () => {
    expect(gateScope).toEqual(expect.arrayContaining(['scripts', 'build']));
  });

  it('в область попадают настоящие файлы обоих деревьев', () => {
    const files = shellFiles(gateScope);
    expect(files).toContain('scripts/harden-host.sh');
    expect(files).toContain('build/vendor-pins.sh');
    // Симлинки scripts/dist/* отсеяны: иначе каждое замечание печаталось бы
    // дважды. Отдельными файлами scripts/dist/* остаются под линтером.
    expect(files).toContain('scripts/dist/install.sh');
    expect(files).not.toContain('scripts/dist/harden-host.sh');
  });
});

// Прогон настоящего линтера. Пропускается, если его нет или версия не та:
// вердикт shellcheck зависит от версии (rc.94 — 0.9.0 отверг то, что
// пропускает 0.11.0), и тест, падающий на чужой версии, обесценил бы гейт
// ровно так же, как непин в CI.
describe.skipIf(localVersion !== PINNED_VERSION)(
  `shellcheck ${PINNED_VERSION} — чисто по всей области гейта`,
  () => {
    // Запас по времени: линтер разбирает три десятка файлов, из них
    // harden-host.sh — под две тысячи строк. Дефолтные 5 с он перебирает.
    it('ни одного замечания в scripts/** и build/**', () => {
      const files = shellFiles(gateScope);
      expect(files.length).toBeGreaterThan(10);
      const r = spawnSync('shellcheck', ['--format=gcc', '--exclude=SC1091', ...files], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      expect(`${r.stdout}${r.stderr}`.trim()).toBe('');
      expect(r.status).toBe(0);
    }, 60_000);
  },
);
