/**
 * Ничто под `src/` не должно быть скрыто от git.
 *
 * ЗАЧЕМ. Файл, попавший под правило `.gitignore`, существует только на машине,
 * где его создали. Локально всё работает — сборка зелёная, тесты зелёные,
 * страница открывается; ломается на ЧИСТОМ КЛОНЕ, то есть в CI и у любого
 * второго человека. Так и вышло: правило `data/` (без ведущего слэша) ловило
 * каталог на любой глубине и молча съело `src/data/github.json` — запечённые
 * цифры репозитория. Обнаружилось это первым же прогоном публикации, после
 * коммита, пуша и переключения настроек.
 *
 * Правило простое и без исключений: `src/` — это исходники. Всё, что не должно
 * ехать в репозиторий (сборка, кэши, PII), лежит вне `src/`.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';

/** Файлы под `src/`, которые git игнорирует. */
function ignoredUnderSrc(): string[] {
  const out = execFileSync(
    'git',
    ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', 'src/'],
    { cwd: process.cwd(), encoding: 'utf8' },
  );
  return out.split('\n').filter(Boolean);
}

/** Файлы под `src/`, которые git видит, но которых нет в индексе. */
function untrackedUnderSrc(): string[] {
  const out = execFileSync('git', ['ls-files', '--others', '--exclude-standard', 'src/'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  });
  return out.split('\n').filter(Boolean);
}

describe('исходники видны git', () => {
  it('ни один файл под src/ не игнорируется', () => {
    const ignored = ignoredUnderSrc();
    expect(
      ignored,
      `под src/ есть игнорируемое — на чистом клоне этих файлов не будет:\n  ${ignored.join('\n  ')}`,
    ).toEqual([]);
  });

  it('ни один файл под src/ не остался неотслеживаемым', () => {
    const untracked = untrackedUnderSrc();
    expect(
      untracked,
      `под src/ есть незакоммиченное — проверьте, не забыт ли git add:\n  ${untracked.join('\n  ')}`,
    ).toEqual([]);
  });
});
