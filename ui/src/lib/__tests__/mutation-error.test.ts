import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

// Два агента волны 5 независимо добавили этот импорт разными путями
// (`@/i18n` и `../../i18n`); git слил их текстом, дав дубль. Оставлен алиас —
// так пишут остальные тесты зоны.
import { ru } from '@/i18n';
import { mutationErrorText } from '../mutation-error';

const SRC = resolve(import.meta.dirname, '../..');

describe('mutationErrorText', () => {
  it('отдаёт текст сервера, когда он есть', () => {
    const err = new Error('У проекта есть база данных fdb_shop — сначала удалите её');
    expect(mutationErrorText(err, 'Ошибка удаления')).toBe(
      'У проекта есть база данных fdb_shop — сначала удалите её',
    );
  });

  it('падает на запасной текст, когда сообщения нет', () => {
    expect(mutationErrorText(new Error(''), 'Ошибка удаления')).toBe('Ошибка удаления');
    expect(mutationErrorText(new Error('   '), 'Ошибка удаления')).toBe('Ошибка удаления');
    expect(mutationErrorText(undefined, 'Ошибка удаления')).toBe('Ошибка удаления');
    expect(mutationErrorText(null, 'Ошибка удаления')).toBe('Ошибка удаления');
  });

  it('понимает не-Error объект с полем message (ответ старого бэкенда)', () => {
    expect(mutationErrorText({ message: 'Сервер занят' }, 'Ошибка')).toBe('Сервер занят');
  });

  it('не показывает служебный «Unauthorized» — на него панель уже увела на /login', () => {
    expect(mutationErrorText(new Error('Unauthorized'), 'Ошибка удаления')).toBe('Ошибка удаления');
  });
});

/**
 * QA F-19: страница настроек проекта выбрасывала объяснение сервера в
 * `onError: () => toast.error('Ошибка удаления')`. Отказ 409 на удаление
 * проекта с базой несёт ТОЧНЫЙ текст «сначала удалите базу» — без него
 * владелец, набравший имя проекта для подтверждения, читает отказ как
 * поломку панели. Инвариант 12 карты docs/map/ui.md.
 *
 * Drift-guard, а не рендер-тест: `ui/vitest.config.ts` не поднимает jsdom
 * (инвариант 5), поэтому `.tsx` читается как текст.
 */
describe('QA F-19: мутации настроек проекта не глушат сообщение сервера', () => {
  const src = readFileSync(resolve(SRC, 'pages/project-settings.tsx'), 'utf8');

  it('ни один onError не выбрасывает ошибку целиком', () => {
    const blind = src.match(/onError:\s*\(\s*\)\s*=>/g) ?? [];
    expect(blind).toEqual([]);
  });

  it('удаление проекта показывает текст сервера', () => {
    expect(src).toContain("from '@/lib/mutation-error'");
    expect(src).not.toContain("toast.error('Ошибка удаления')");
    expect(src).toContain('mutationErrorText(err');
  });

  it('каждый onError страницы принимает ошибку', () => {
    const handlers = src.match(/onError:\s*\(([^)]*)\)/g) ?? [];
    expect(handlers.length).toBeGreaterThan(4);
    for (const h of handlers) expect(h).toContain('err');
  });
});

/* ------------------------------------------------------------------ *
 * ROADMAP §3.31 — тот же страж, но на ВЕСЬ ui/src
 * ------------------------------------------------------------------ */

/**
 * До §3.31 проверка выше стерегла один-единственный файл — тот, который
 * вычистили по QA F-19. Приём `onError: () => toast.error('Не удалось …')`
 * при этом спокойно жил ещё в девяти местах панели: смена домена платформы
 * (сервер отвечает СПИСКОМ конфликтующих адресов), отвязка домена проекта
 * (там заглушка была прямо обратной по смыслу — `CADDY_ERROR` говорит «домен
 * отвязан, но пока отвечает», а панель писала «не удалось отвязать»),
 * создание проекта, второй фактор, сохранение переменных окружения.
 *
 * Поэтому страж переехал на весь `ui/src`. Тексты он не проверяет — их пишет
 * сервер; он проверяет, что обработчик вообще ПОЛУЧАЕТ ошибку и заглядывает в
 * неё. Обработчик без аргумента показать причину не может физически.
 */
function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : walk(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/**
 * Тело стрелочной функции, начиная сразу за `=>`: считаем скобки, пока не
 * вернёмся на исходную глубину. Нужно ровно затем, чтобы не спутать аргумент
 * одного обработчика с одноимённым аргументом соседнего.
 */
function arrowBody(source: string, arrowEnd: number): string {
  let depth = 0;
  for (let i = arrowEnd; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') {
      if (depth === 0) return source.slice(arrowEnd, i);
      depth--;
    } else if (ch === ',' && depth === 0) return source.slice(arrowEnd, i);
  }
  return source.slice(arrowEnd);
}

/**
 * Комментарии не в счёт — тот же приём, что в `confirm-wiring.test.ts`: в
 * доке `lib/mutation-error.ts` глушитель ЦИТИРУЕТСЯ как то, что убрали.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function readCode(file: string): string {
  return stripComments(readFileSync(file, 'utf8'));
}

interface OnErrorHandler {
  file: string;
  params: string;
  body: string;
}

function onErrorHandlers(file: string): OnErrorHandler[] {
  const source = readCode(file);
  const found: OnErrorHandler[] = [];
  const re = /onError:\s*(?:async\s+)?\(([^)]*)\)\s*=>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    found.push({ file, params: m[1] ?? '', body: arrowBody(source, m.index + m[0].length) });
  }
  return found;
}

describe('§3.31: ни один onError панели не глушит сообщение сервера', () => {
  const files = walk(SRC);
  const handlers = files.flatMap(onErrorHandlers);

  it('обработчиков достаточно, чтобы страж что-то стерёг', () => {
    // Страховка от «регексп перестал матчиться — тест позеленел на пустоте».
    expect(handlers.length).toBeGreaterThan(30);
  });

  it('обработчик без аргумента — это выброшенная причина отказа', () => {
    const blind = files
      .filter((f) => /onError:\s*(?:async\s+)?\(\s*\)\s*=>/.test(readCode(f)))
      .map((f) => f.slice(SRC.length + 1));
    expect(blind).toEqual([]);
  });

  it('каждый обработчик заглядывает в полученную ошибку', () => {
    const ignoring = handlers
      .filter((h) => {
        const name = (h.params.split(':')[0] ?? '').trim();
        return !name || !new RegExp(`\\b${name}\\b`).test(h.body);
      })
      .map((h) => `${h.file.slice(SRC.length + 1)}: onError(${h.params})`);
    expect(ignoring).toEqual([]);
  });

  /**
   * §3.31-остаток. Сырой `err.message` инвариант 12 формально не нарушает —
   * текст сервера он ПОКАЗЫВАЕТ, — и потому прошлый страж его пропускал. Но
   * `mutationErrorText` делает две вещи, которых сырое поле не делает:
   * отсеивает пустое сообщение (пустой тост — это тост «ничего не
   * произошло» поверх неудачи) и два СЛУЖЕБНЫХ маркера (`Unauthorized`,
   * `Setup required`), за которыми клиент уже сделал редирект: показывать их
   * значит объяснять человеку отказ словом, к его действию не относящимся.
   *
   * Исключение ровно одно и осознанное: `login.tsx` ветвится по `code`, и в
   * ветке `VALIDATION_ERROR` показывает текст сервера дословно — там он про
   * ФОРМУ и одинаков для всех, а до `Unauthorized` эта ветка не доходит.
   */
  it('сырой .message в тосте не остался — только через mutationErrorText', () => {
    const RAW_ALLOWED = ['pages/login.tsx'];
    const raw = files
      .filter((f) => /toast\.error\([^)]*\b\w+\.message\b/.test(readCode(f)))
      .map((f) => f.slice(SRC.length + 1))
      .filter((rel) => !RAW_ALLOWED.includes(rel));
    expect(raw).toEqual([]);
  });
});

describe('§3.31: отказы, у которых заглушка врала по смыслу', () => {
  /**
   * Волна 5: запасной текст уехал в словарь панели, поэтому проверка идёт по
   * ДВУМ половинам — страница обязана звать ключ, а ключ обязан держать ту же
   * подпись. Искать саму строку в `.tsx` больше нельзя: она там не лежит, и
   * тест начал бы отвечать «нет», когда она просто переехала.
   */
  it('отвязка домена показывает CADDY_ERROR — «отвязан, но пока отвечает»', () => {
    const page = readFileSync(resolve(SRC, 'pages/project-domain.tsx'), 'utf8');
    expect(page).toContain("mutationErrorText(err, t('projectsDomainRemoveFailed'))");
    expect(ru.projectsDomainRemoveFailed).toBe('Не удалось отвязать домен');
  });

  it('создание проекта показывает, какое имя или домен заняты', () => {
    const page = readFileSync(resolve(SRC, 'pages/new-project.tsx'), 'utf8');
    expect(page).toContain("from '@/lib/mutation-error'");
    expect(page).toContain('mutationErrorText(err');
  });

  it('смена домена платформы показывает список конфликтующих адресов', () => {
    // Задача 2.2 (ИА панели): `DomainSection` переехала из
    // `pages/platform-settings.tsx` в `components/settings-domain-section.tsx`.
    const page = readFileSync(resolve(SRC, 'components/settings-domain-section.tsx'), 'utf8');
    // Волна 5 (словарь): заглушка переехала под ключ. Проверяем обе половины —
    // что заглушка вообще передана в `mutationErrorText` (иначе ответ сервера
    // потеряется) и что её текст не подменили.
    expect(page).toContain("mutationErrorText(err, t('platformSettingsDomainUpdateFailed'))");
    expect(ru.platformSettingsDomainUpdateFailed).toBe('Не удалось обновить домен');
  });
});
