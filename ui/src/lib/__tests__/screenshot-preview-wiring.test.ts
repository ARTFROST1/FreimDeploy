import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ru } from '../../i18n';

/**
 * Замок карточки «Продакшн» (ROADMAP §3.12) — drift-guard, читающий `.tsx`
 * ТЕКСТОМ: `ui/vitest.config.ts` не поднимает jsdom и берёт только `*.test.ts`
 * (инвариант 5 карты `docs/map/ui.md`), отрендерить компонент здесь нечем.
 *
 * ПОЧЕМУ ПРОВЕРЯЮТСЯ ОБЕ ПОЛОВИНЫ. Волной 5 подписи уехали из разметки в
 * `ui/src/i18n/`, и проверка «в файле есть слово „устарел“» после этого
 * отвечает «нет» и на удалении строки, и на её переезде — то есть врёт в обе
 * стороны (карта `docs/map/ui.md`, строка про перенос строк в словарь).
 * Поэтому каждая подпись проверяется парой: разметка зовёт КЛЮЧ, и за ключом
 * лежит подпись С НУЖНЫМ СМЫСЛОМ. Ключ без словарной записи — молчаливое
 * `undefined` на экране; запись без вызова — мёртвая строка.
 */

const REPO = resolve(import.meta.dirname, '../../../..');
const PREVIEW = resolve(REPO, 'ui/src/components/production-preview.tsx');

/** Комментарии не в счёт: они по-русски и объясняют, ПОЧЕМУ так сделано. */
function code(source: string): string {
  return source
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

const source = code(readFileSync(PREVIEW, 'utf8'));

/** Ключи словаря, которые разметка реально зовёт: `t('key')` и `ru.key(`. */
const called = new Set<string>([
  ...[...source.matchAll(/\bt\(\s*'([A-Za-z0-9_]+)'\s*\)/g)].map((m) => m[1] as string),
  ...[...source.matchAll(/\bru\.([A-Za-z0-9_]+)\s*\(/g)].map((m) => m[1] as string),
]);

/**
 * Подпись → фрагмент, по которому видно, что она о ТОМ САМОМ. Не полный текст:
 * формулировку владелец правит, а смысл — нет.
 */
const LABELS: Record<string, string> = {
  componentsPreviewNoDomain: 'Домен',
  componentsPreviewStale: 'депло',
  componentsPreviewFailed: 'не удалась',
  componentsPreviewCapture: 'превью',
  componentsPreviewRecapture: 'превью',
  componentsPreviewCaptureError: 'превью',
  componentsPreviewFrameAlt: 'страниц',
};

/** Подписи с подстановкой — функции модуля, `t()` их не принимает по типу. */
const TEMPLATES: Record<string, [string, string]> = {
  componentsPreviewCapturedAt: ['2 ч назад', '2 ч назад'],
  componentsPreviewFailureReason: ['таймаут', 'таймаут'],
};

describe('превью проекта: разметка зовёт ключ, ключ держит подпись (§3.12)', () => {
  it('файл прочитан и не пуст — иначе весь замок зелёный по недосмотру', () => {
    expect(source.length).toBeGreaterThan(1000);
    expect(called.size).toBeGreaterThan(5);
  });

  for (const [key, fragment] of Object.entries(LABELS)) {
    it(`${key}: зовётся из разметки и лежит в словаре`, () => {
      expect(called, `подпись ${key} перестала вызываться из production-preview.tsx`).toContain(
        key,
      );
      const value = (ru as Record<string, unknown>)[key];
      expect(typeof value, `${key} нет в ui/src/i18n/components.ts`).toBe('string');
      expect(String(value).toLowerCase()).toContain(fragment.toLowerCase());
    });
  }

  for (const [key, [arg, expected]] of Object.entries(TEMPLATES)) {
    it(`${key}: функция подстановки зовётся и подставляет аргумент`, () => {
      expect(called).toContain(key);
      const fn = (ru as Record<string, unknown>)[key];
      expect(typeof fn, `${key} обязан быть ФУНКЦИЕЙ модуля, а не строкой`).toBe('function');
      expect((fn as (v: string) => string)(arg)).toContain(expected);
    });
  }
});

describe('превью проекта: состояния карточки не переехали в разметку', () => {
  it('решение «что показать» принимает чистый модуль, а не JSX', () => {
    // Иначе шесть состояний карточки не проверяет ничто: jsdom здесь нет.
    expect(source).toMatch(/screenshotView\(/);
    expect(source).toMatch(/lastSuccessfulDeployAt\(/);
  });

  it('фирменная заглушка на месте — «кадра нет» это не пустая рамка', () => {
    expect(source).toMatch(/<SiteFavicon\b/);
    expect(source).toMatch(/extractPalette|paletteFrom/);
  });

  it('кнопка съёмки стоит за правом manage_projects (инвариант 8)', () => {
    expect(source).toMatch(/can\(user,\s*'manage_projects'\)/);
    // Скрытая кнопка = отвергнутый запрос: показывать её без права значит
    // учить кликать по тому, что сервер вернёт 403.
    expect(source).toMatch(/view\.canCapture/);
  });

  it('кадр берётся с адреса, несущего метку версии', () => {
    // Без метки браузер отдаёт прежний PNG из кэша `max-age`, и кнопка
    // «обновить превью» выглядит сломанной, хотя съёмка прошла.
    expect(source).toMatch(/projectScreenshotSrc\(projectId,\s*view\.capturedAt\)/);
  });

  it('отказ мутации показывает текст сервера (инвариант 12)', () => {
    expect(source).toMatch(/mutationErrorText\(\s*e\s*,/);
  });

  it('«занято» (429) отличается от поломки', () => {
    // Единственный отказ маршрута, при котором ничего не сломалось: слот один
    // на панель. Красный тост тут посылает владельца чинить исправное.
    expect(source).toMatch(/isScreenshotBusy\(\s*e\s*\)/);
    expect(source).toMatch(/toast\.info\(/);
    expect(source).toMatch(/toast\.error\(/);
  });

  it('ответ съёмки КЛАДЁТСЯ в кэш, а не выбрасывается ради перезапроса', () => {
    // `invalidateQueries` здесь терял ПЕРВЫЙ в жизни проекта провал: писать
    // его в БД некуда (`bytes` NOT NULL), сервер отдаёт его прямо в ответе, а
    // перезапрос читает ту же пустую таблицу и рисует «кадра нет».
    expect(source).toMatch(/setQueryData\(\s*\['project-screenshot',\s*projectId\]/);
    expect(source).not.toMatch(/invalidateQueries\(\s*\{\s*queryKey:\s*\['project-screenshot'/);
  });
});

describe('превью проекта: цвет — токенами, а не палитрой', () => {
  it('провал съёмки красится СОСТОЯНИЕМ, а не токеном действия', () => {
    // Таблица трёх красных токенов, `docs/map/ui.md`: `--destructive` — заливка
    // разрушающего ДЕЙСТВИЯ, а «съёмка сломалась» — состояние.
    expect(source).toMatch(/text-status-error/);
    expect(source).not.toMatch(/(?:text|border|ring)-destructive\b/);
  });

  it('ни одного класса прямой палитры Tailwind — у панели две темы', () => {
    const palette =
      /\b(?:bg|text|border|ring|from|via|to|fill|stroke|outline|decoration)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\d{2,3}\b/g;
    expect(source.match(palette) ?? []).toEqual([]);
  });
});
