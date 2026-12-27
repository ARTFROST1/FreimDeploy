// Инвариант локали для ВСЕХ валидирующих root-хелперов (BKP-F6, ROADMAP §6.18).
//
// Зачем файл существует. Диапазоны в bash-регексах (`[a-z0-9]`, `[!-~]`)
// сравниваются по КОЛЛАЦИИ ЛОКАЛИ, а не по кодам символов. Под `en_US.UTF-8` —
// дефолт обычного Debian-хоста — glibc сортирует aAbBcC…, поэтому `[a-z]`
// перестаёт значить «строчная латиница»: в него попадают и заглавные. Живьём
// это уже стоило волны бэкапов (BKP-F6: `[!-~]` не принимал ни одного
// нормального S3-ключа, провижининг агента не проходил ни на одном хосте) —
// там проверка стала СЛИШКОМ строгой. Обратная сторона той же монеты опаснее:
// у `fd-create-user` и `fd-install-unit` та же коллация делает проверку
// СЛИШКОМ ДОБРОЙ — `USER_RE` под UTF-8 пропускает `fd-Foo`, хотя написано
// `[a-z0-9]`. Валидация, которая зависит от переменной окружения вызывающего,
// — это не строгость, а лотерея.
//
// Проверок две, и обе нужны:
//   * структурная — пин есть в самом скрипте, и он идёт ДО первого кода.
//     Работает на любой платформе и ловит удаление фикса. Она же ловит НОВЫЙ
//     хелпер: список ниже — весь набор sudoers-хелперов, а не выборка.
//   * поведенческая — настоящий регэксп из файла прогоняется в bash под
//     UTF-8-локалью. Регрессию она ловит только там, где коллация
//     действительно широкая (glibc: CI и целевые хосты); на BSD-libc (macOS)
//     половина про «без пина было бы плохо» самокалибруется и пропускается.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

/**
 * Все хелперы, которым sudoers-набор (`harden-host.sh`, секция 8c) даёт root
 * без спецификации аргументов, — то есть все, кто валидирует свой ввод САМ.
 * Появился новый — он обязан попасть сюда, и тест об этом напомнит падением.
 */
const VALIDATING_HELPERS = [
  'fd-create-user',
  'fd-install-unit',
  'fd-run-build',
  'fd-backup-config',
  'fd-restore-apply',
  'fd-db',
] as const;

function helperSource(name: string): string {
  return readFileSync(path.join(ROOT, 'scripts', name), 'utf8');
}

/** Первая исполняемая строка скрипта, не считая shebang, комментариев и `set`. */
function firstExecutableLine(source: string): string {
  return (
    source
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l !== '' && !l.startsWith('#') && l !== 'set -euo pipefail' && l !== 'set -e') ??
    ''
  );
}

describe('валидирующие root-хелперы — пин локали (BKP-F6, §6.18)', () => {
  for (const helper of VALIDATING_HELPERS) {
    it(`${helper} пинит LC_ALL=C до первого исполняемого выражения`, () => {
      expect(firstExecutableLine(helperSource(helper))).toBe('export LC_ALL=C');
    });
  }
});

/** Локаль вида *.UTF-8, если она есть на этой машине. */
const utf8Locale = (() => {
  const r = spawnSync('locale', ['-a'], { encoding: 'utf8' });
  const list = (r.stdout ?? '').split('\n').map((l) => l.trim());
  return (
    list.find((l) => /^en_US\.(utf8|UTF-8)$/.test(l)) ??
    list.find((l) => /\.(utf8|UTF-8)$/.test(l)) ??
    null
  );
})();

/** Проверяет строку настоящим регэкспом из хелпера, в заданной локале. */
function matchesUnderLocale(re: string, value: string, locale: string | null): boolean {
  const r = spawnSync(
    'bash',
    ['-c', `[[ "$1" =~ ${re} ]] && echo MATCH || echo NO`, 'probe', value],
    {
      encoding: 'utf8',
      env: locale === null ? { ...process.env } : { ...process.env, LANG: locale, LC_ALL: locale },
    },
  );
  return (r.stdout ?? '').includes('MATCH');
}

/**
 * Широка ли коллация на этой платформе, то есть проявляется ли вообще та
 * поломка, ради которой пин существует. glibc — да, BSD-libc (macOS) — нет.
 */
const collationIsWide = utf8Locale !== null && matchesUnderLocale('^[a-z]+$', 'Foo', utf8Locale);

describe('LC_ALL=C — пин load-bearing, а не украшение', () => {
  // Настоящие регэкспы, вырезанные из файлов: тест обязан падать, если
  // изменится сам регэксп, а не только комментарий рядом с ним.
  const USER_RE = (() => {
    const m = helperSource('fd-create-user').match(/^USER_RE='(.+)'$/m);
    if (!m) throw new Error('USER_RE не найден в fd-create-user');
    return m[1];
  })();
  const UNIT_RE = (() => {
    const m = helperSource('fd-install-unit').match(/\[\[ "\$\{name\}" =~ (\^fd-\S+\$) \]\]/);
    if (!m) throw new Error('проверка имени юнита не найдена в fd-install-unit');
    return m[1];
  })();

  it('под LC_ALL=C имя с заглавными отвергается обоими хелперами', () => {
    expect(matchesUnderLocale(USER_RE, 'fd-Shop', 'C')).toBe(false);
    expect(matchesUnderLocale(USER_RE, 'fd-shop', 'C')).toBe(true);
    expect(matchesUnderLocale(UNIT_RE, 'fd-Shop', 'C')).toBe(false);
    expect(matchesUnderLocale(UNIT_RE, 'fd-shop', 'C')).toBe(true);
  });

  // Тут и видно цену пина: БЕЗ него ровно те же регэкспы на glibc пропускают
  // то, что запрещено написанным в них диапазоном.
  it.skipIf(!collationIsWide)(
    'без пина под UTF-8-локалью те же регэкспы пропустили бы заглавные',
    () => {
      expect(matchesUnderLocale(USER_RE, 'fd-Shop', utf8Locale)).toBe(true);
      expect(matchesUnderLocale(UNIT_RE, 'fd-Shop', utf8Locale)).toBe(true);
    },
  );
});

/**
 * fd-mtls — тот же класс проблемы, но ОТДЕЛЬНЫМ блоком, а не строкой в
 * `VALIDATING_HELPERS` (§3.48).
 *
 * Список выше значит ровно одно: «все хелперы, которым sudoers-набор даёт root
 * без спецификации аргументов». Его ценность в том, что новый sudoers-грант
 * обязан появиться там же — размой смысл списка, и это напоминание перестанет
 * работать. `fd-mtls` в sudoers НЕТ и быть не должно (инвариант 8 в
 * docs/map/security.md: панель не выпускает сертификаты, выпуск — рука
 * оператора по SSH), поэтому цена дыры тут ниже: вызывающий уже root.
 *
 * Но она не нулевая. Имя устройства становится ИМЕНЕМ ФАЙЛА в `clients/` и
 * CN сертификата, а `[a-zA-Z0-9]` под широкой коллацией glibc принимает не
 * только латиницу: диакритика (`é`, `ü`) сортируется ВНУТРИ диапазона a–z.
 * Валидатор, написанный чтобы пропускать «скучные» имена, начинает пропускать
 * непечатаемое в CN и неожиданное в путях — и зависит это от переменной
 * окружения того, кто хелпер запустил.
 */
describe('fd-mtls — пин локали (§3.48)', () => {
  const source = helperSource('fd-mtls');

  it('пинит LC_ALL=C до первого исполняемого выражения', () => {
    expect(firstExecutableLine(source)).toBe('export LC_ALL=C');
  });

  const NAME_RE = (() => {
    const m = source.match(/\[\[ "\$name" =~ (\S+) \]\]/);
    if (!m) throw new Error('validate_name не найден в fd-mtls');
    return m[1];
  })();

  it('под LC_ALL=C имя из латиницы принимается, а диакритика — нет', () => {
    expect(matchesUnderLocale(NAME_RE, 'macbook', 'C')).toBe(true);
    expect(matchesUnderLocale(NAME_RE, 'café', 'C')).toBe(false);
    expect(matchesUnderLocale(NAME_RE, 'café', 'C')).toBe(false);
  });

  // Самокалибровка, как и у блока выше: половина «без пина было бы плохо»
  // проверяется только там, где коллация действительно принимает диакритику
  // в диапазон a–z (glibc: CI и целевые хосты; BSD-libc на macOS — нет).
  const accentsCollateWide =
    utf8Locale !== null && matchesUnderLocale('^[a-z]+$', 'café', utf8Locale);

  it.skipIf(!accentsCollateWide)('без пина тот же регэксп пропустил бы диакритику', () => {
    expect(matchesUnderLocale(NAME_RE, 'café', utf8Locale)).toBe(true);
  });
});
