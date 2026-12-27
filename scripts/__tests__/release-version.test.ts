import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

/**
 * НОМЕР РЕЛИЗА НЕ ИМЕЕТ ПРАВА УМЕНЬШАТЬСЯ.
 *
 * До этого теста правило выбора версии было скопировано в два места
 * (`scripts/release.sh` и шаг «Resolve version» в `.github/workflows/release.yml`),
 * и обе копии знали ровно одну серию: `git tag -l 'v0.2.0-rc.*'`. Пока серия
 * была одна, это работало. Но первый же релиз вне серии превращал автоматику в
 * ловушку: после `v0.3.0` команда без аргумента снова посчитала бы
 * `0.2.0-rc.100` — номер НИЖЕ выпущенного.
 *
 * Почему это убивает парк, а не просто путает теги: GitHub отдаёт в
 * `releases/latest` последний по ВРЕМЕНИ релиз, а не по номеру. Установленный
 * на чужих машинах CLI спрашивает именно `releases/latest` и ставит что дадут.
 * То есть весь парк скачал бы старый код и накатил его поверх уже мигрированной
 * базы — с зелёным healthcheck и без единой ошибки в момент установки.
 *
 * Поэтому здесь проверяется поведение на НАСТОЯЩИХ тегах во временном
 * репозитории, а не наличие нужных строк в скрипте.
 */
const RULE = path.resolve(import.meta.dirname, '..', 'release-version.sh');

let repo: string | undefined;

/**
 * Репозиторий с тегом `tag` и коммитами после него — по одному на каждое
 * переданное сообщение. Нужен для правила «номер выводится из коммитов»:
 * проверять его на настоящей истории, а не на строках в скрипте.
 */
function makeRepoWithCommits(tag: string, subjects: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fd-relver-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  git('commit', '-q', '--allow-empty', '-m', 'seed');
  git('tag', tag);
  for (const subject of subjects) git('commit', '-q', '--allow-empty', '-m', subject);
  return dir;
}

function makeRepo(tags: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fd-relver-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  git('commit', '-q', '--allow-empty', '-m', 'seed');
  for (const tag of tags) git('tag', tag);
  return dir;
}

/** Запускает правило в подготовленном репозитории. */
function run(cwd: string, ...args: string[]) {
  const r = execFileSync('bash', [RULE, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  return r.trim();
}

function runExpectingFailure(cwd: string, ...args: string[]) {
  try {
    execFileSync('bash', [RULE, ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
  } catch (err) {
    const e = err as { status: number; stderr: string };
    return { status: e.status, stderr: e.stderr };
  }
  throw new Error(`ожидался отказ, но команда прошла: ${args.join(' ')}`);
}

afterEach(() => {
  if (repo) rmSync(repo, { recursive: true, force: true });
  repo = undefined;
});

describe('следующая версия', () => {
  it('двигает rc самого свежего тега — какой бы серии он ни был', () => {
    repo = makeRepo(['v0.2.0-rc.98', 'v0.2.0-rc.99']);
    expect(run(repo, 'next')).toBe('0.2.0-rc.100');
  });

  it('не застревает на прежней серии, когда появилась новая', () => {
    // Ровно тот случай, ради которого написан файл: старая серия существует и
    // длиннее, но самый свежий тег принадлежит новой.
    repo = makeRepo(['v0.2.0-rc.99', 'v0.3.0-rc.1']);
    expect(run(repo, 'next')).toBe('0.3.0-rc.2');
  });

  it('на финальном теге не выдумывает номер, а выводит его из коммитов', () => {
    // Раньше здесь стоял отказ «решает человек». Он был честен, но означал,
    // что номер выбирается на глаз — так 0.3.9 стало 0.4.0, и ничто в
    // репозитории не объясняло, почему не 0.3.10. Теперь решение выводимо;
    // отказ остался только там, где вывести его действительно нельзя —
    // см. «на финальном теге номер выводится из коммитов».
    repo = makeRepoWithCommits('v0.3.0', ['fix: чинит']);
    expect(run(repo, 'next')).toBe('0.3.1');
  });

  it('в пустом репозитории предлагает первый rc, а не падает', () => {
    repo = makeRepo([]);
    expect(run(repo, 'next')).toBe('0.1.0-rc.1');
  });
});

describe('на финальном теге номер выводится из коммитов', () => {
  it('видит feat — двигает минор и обнуляет патч', () => {
    repo = makeRepoWithCommits('v0.3.9', ['fix: чинит', 'feat: добавляет', 'docs: пишет']);
    expect(run(repo, 'next')).toBe('0.4.0');
  });

  it('воспроизводит решение, принятое человеком на 0.3.9', () => {
    // Это не абстрактный пример: ровно так 0.3.9 стало 0.4.0 — влилась фича.
    // Если правило когда-нибудь начнёт отвечать 0.3.10, оно врёт истории.
    repo = makeRepoWithCommits('v0.3.9', ['feat(landing): контент-модель']);
    expect(run(repo, 'next')).toBe('0.4.0');
  });

  it('без единого feat — двигает патч, а не минор', () => {
    repo = makeRepoWithCommits('v0.4.0', ['fix: чинит', 'chore: прибирает']);
    expect(run(repo, 'next')).toBe('0.4.1');
  });

  it('после 0.3.9 патч — это 0.3.10, а не новая серия', () => {
    // Три числа — независимые счётчики, а не разряды: девятка ничего не
    // переполняет. Ошибка здесь стоит дорого: prune на серверах сортирует
    // каталоги релизов через `sort -V`, и текстовое сравнение выкосило бы
    // свежий 0.3.10 как «старший» относительно 0.3.9.
    repo = makeRepoWithCommits('v0.3.9', ['fix: чинит']);
    expect(run(repo, 'next')).toBe('0.3.10');
  });

  it('до 1.0.0 ломающая правка двигает МИНОР — единицу автоматика не ставит', () => {
    // 1.0.0 — обещание не ломать контракт (frostdeploy.json, команда, пути,
    // FD_*, поля API). Обещание даёт человек, а не счётчик.
    repo = makeRepoWithCommits('v0.4.0', ['feat!: другой формат конфига']);
    expect(run(repo, 'next')).toBe('0.5.0');
  });

  it('после 1.0.0 ломающая правка двигает мажор', () => {
    repo = makeRepoWithCommits('v1.2.3', ['refactor!: убран старый флаг']);
    expect(run(repo, 'next')).toBe('2.0.0');
  });

  it('BREAKING CHANGE в теле считается наравне с восклицательным знаком', () => {
    repo = makeRepoWithCommits('v1.0.0', ['fix: мелочь\n\nBREAKING CHANGE: поле убрано']);
    expect(run(repo, 'next')).toBe('2.0.0');
  });

  it('ОТКАЗЫВАЕТСЯ, когда встретил коммит не по конвенции', () => {
    // Молча посчитать незнакомый тип патчем — значит однажды выпустить фичу
    // под видом починки, а парк обновляется сам и без спроса.
    repo = makeRepoWithCommits('v0.4.0', ['fix: чинит', 'просто так, без типа']);
    const { status, stderr } = runExpectingFailure(repo, 'next');
    expect(status).not.toBe(0);
    expect(stderr).toContain('просто так, без типа');
    expect(stderr).toContain('pnpm release');
  });

  it('merge-коммиты не ломают подсчёт', () => {
    // Под тегом v0.4.0 стоит именно merge-коммит «merge main into feat: …».
    // Считать его содержанием — значит валить каждый релиз после слияния.
    repo = makeRepoWithCommits('v0.4.0', ['fix: чинит']);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: repo as string, stdio: 'pipe' });
    git('checkout', '-q', '-b', 'side', 'v0.4.0');
    git('commit', '-q', '--allow-empty', '-m', 'feat: сбоку');
    git('checkout', '-q', '-');
    git('merge', '-q', '--no-ff', '-m', 'merge side into main', 'side');
    expect(run(repo, 'next')).toBe('0.5.0'); // feat из ветки учтён, merge — нет
  });

  it('отказывается, когда после тега нет ни одного коммита', () => {
    repo = makeRepoWithCommits('v0.4.0', []);
    const { status, stderr } = runExpectingFailure(repo, 'next');
    expect(status).not.toBe(0);
    expect(stderr).toContain('релизить нечего');
  });

  it('разбор идёт в stderr — на stdout только номер', () => {
    // `next` вызывают из workflow и подставляют результат в переменную:
    // любая пояснительная строка на stdout сломала бы версию.
    repo = makeRepoWithCommits('v0.4.0', ['feat: добавляет']);
    expect(run(repo, 'next')).toBe('0.5.0');
  });
});

describe('версия обязана быть свежее выпущенной', () => {
  it('пропускает движение вверх по минору', () => {
    repo = makeRepo(['v0.2.0-rc.99']);
    expect(() => run(repo, 'check', '0.3.0')).not.toThrow();
    // Ведущая «v» не должна менять решение — её пишут по привычке.
    expect(() => run(repo, 'check', 'v0.3.0')).not.toThrow();
  });

  it('ОТКЛОНЯЕТ возврат в прежнюю серию после нового минора', () => {
    // Главный сценарий: 0.3.0 уже выпущен, автоматика (или рука) предлагает
    // 0.2.0-rc.100. По времени он новее, по номеру — старее.
    repo = makeRepo(['v0.2.0-rc.99', 'v0.3.0']);
    const { status, stderr } = runExpectingFailure(repo, 'check', '0.2.0-rc.100');
    expect(status).not.toBe(0);
    expect(stderr).toContain('releases/latest');
  });

  it('НЕ считает собственный тег «уже выпущенным»', () => {
    // Workflow, запущенный пушем тега, проверяет версию, тег которой уже
    // создан. Без исключения себя проверка сравнивала бы версию сама с собой и
    // валила бы КАЖДЫЙ релиз по тегу. Защита от повторной публикации того же
    // номера — отдельное правило и живёт у вызывающих (см. ниже).
    repo = makeRepo(['v0.2.0-rc.99', 'v0.3.0']);
    expect(() => run(repo, 'check', '0.3.0')).not.toThrow();
  });

  it('и всё же отклоняет откат назад, даже когда свой тег исключён', () => {
    repo = makeRepo(['v0.2.0-rc.99', 'v0.3.0', 'v0.2.0-rc.100']);
    expect(runExpectingFailure(repo, 'check', '0.2.0-rc.100').status).not.toBe(0);
  });

  it('в пустом репозитории пропускает что угодно — двигаться некуда', () => {
    repo = makeRepo([]);
    expect(() => run(repo, 'check', '0.1.0')).not.toThrow();
  });
});

describe('оба выпускающих пути пользуются одним правилом', () => {
  it('release.sh не считает версию сам', () => {
    const src = execFileSync('cat', [path.resolve(import.meta.dirname, '..', 'release.sh')], {
      encoding: 'utf8',
    });
    expect(src).toContain('release-version.sh next');
    expect(src).toContain('release-version.sh check');
    // Прежняя зашитая серия не должна вернуться копипастой.
    expect(src).not.toContain("git tag -l 'v0.2.0-rc.*'");
    // Повторную публикацию того же номера ловит именно вызывающий: правило
    // свой тег намеренно исключает, иначе релиз по пушу тега невозможен.
    expect(src).toContain('уже существует');
  });

  it('workflow не считает версию сам', () => {
    const src = execFileSync(
      'cat',
      [path.resolve(import.meta.dirname, '..', '..', '.github', 'workflows', 'release.yml')],
      { encoding: 'utf8' },
    );
    expect(src).toContain('release-version.sh next');
    expect(src).toContain('release-version.sh check');
    expect(src).not.toContain("git tag -l 'v0.2.0-rc.*'");
  });
});
