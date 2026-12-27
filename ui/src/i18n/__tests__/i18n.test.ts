import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { declaredKeyCount, ru, t } from '../index';

/**
 * Замок словаря панели.
 *
 * Главное здесь — не проверка орфографии, а два способа молча потерять строку.
 *
 * 1. **Столкновение ключей.** Словарь склеивается ПЛОСКО из семи модулей
 *    (см. шапку `../index.ts`), и одинаковое имя в двух модулях не ошибка для
 *    TypeScript — второй просто перекрывает первого. Экран начинает показывать
 *    чужую подпись, тесты зелёные, заметит человек. Ловится арифметикой: сумма
 *    ключей модулей обязана сойтись с числом ключей склейки.
 *
 * 2. **Английская подпись, приехавшая мимо стиля.** Стиль зафиксирован
 *    владельцем: технические термины ОСТАЮТСЯ английскими, обычная речь —
 *    русская. Поэтому запрет здесь не на латиницу как таковую (иначе `Build
 *    command` и `Root directory` были бы вне закона), а на английское
 *    ПРЕДЛОЖЕНИЕ — конструкцию с глаголом или артиклем, которой в подписи
 *    интерфейса делать нечего.
 */

const I18N_DIR = resolve(import.meta.dirname, '..');

/**
 * Латинские СЛОВА строки — то, по чему решается «фраза или термин».
 *
 * Две отсечки, и обе появились из ложных срабатываний на живом словаре, а не
 * из осторожности:
 *
 * 1. **Одиночная латинская буква, приклеенная к кириллице** — часть русского
 *    слова, а не английское слово. «В DNS нужны две A-записи» несёт `A`, и
 *    первая редакция этого теста разобрала её как английский артикль `a`,
 *    после чего агент волны 5 РАЗРЕЗАЛ живую строку пополам, чтобы обойти
 *    замок. Тест, заставляющий калечить код ради своего прохождения, вреднее
 *    отсутствующего.
 * 2. **Аббревиатуры целиком в верхнем регистре** (`DNS`, `IP`, `TOTP`, `SSH`)
 *    словами английской речи не являются ни в каком смысле — это термины, и
 *    считать их в длину фразы значит объявлять фразой любую русскую строку с
 *    тремя аббревиатурами.
 */
function latinWords(value: string): string[] {
  const words = value.match(/[A-Za-z][A-Za-z'-]*/g) ?? [];
  return words.filter((w) => {
    if (w.length === 1) {
      // Одиночная буква — слово, только если по обе стороны от неё не
      // кириллица: `A-записи` не в счёт, а «a» в английской фразе — да.
      const glued = new RegExp(`[А-Яа-яЁё]-?${w}\\b|\\b${w}-?[А-Яа-яЁё]`).test(value);
      return !glued;
    }
    return w !== w.toUpperCase();
  });
}

describe('словарь панели', () => {
  it('ключи модулей не сталкиваются при плоской склейке', () => {
    // Разойдётся — значит два модуля заняли одно имя, и один молча победил.
    expect(Object.keys(ru)).toHaveLength(declaredKeyCount);
  });

  it('t() отдаёт ровно то, что лежит в словаре', () => {
    for (const [key, value] of Object.entries(ru)) {
      if (typeof value !== 'string') continue;
      expect(t(key as Parameters<typeof t>[0])).toBe(value);
    }
  });

  it('ни одна строка не пустая — пустая подпись это дыра в интерфейсе', () => {
    const empty = Object.entries(ru)
      .filter(([, v]) => typeof v === 'string' && v.trim() === '')
      .map(([k]) => k);
    expect(empty).toEqual([]);
  });

  it('нет английских предложений: термины можно, речь — нет', () => {
    // Артикль или английский глагол-связка = фраза, а не термин.
    const SENTENCE =
      /\b(the|a|an|is|are|was|were|will|would|should|must|use|used|using|set|leave|enter|click|select|choose|make|makes|your|you|this|that|if|when|from|with|for)\b/i;
    const offenders = Object.entries(ru)
      .filter(([, v]) => typeof v === 'string')
      .filter(([, v]) => {
        const latin = latinWords(v as string);
        // Одно-два латинских слова — это термин (`Build command`, `Root
        // directory`). Фразой считаем от трёх слов, и только со связкой.
        return latin.length >= 3 && SENTENCE.test(latin.join(' '));
      })
      .map(([k, v]) => `${k}: ${String(v)}`);
    expect(offenders).toEqual([]);
  });

  it('в словаре нет имён с диска клиента — их перевод ломает деплой', () => {
    // Список — из рамки `AGENTS.md`: это не подписи, а команды, пути и
    // переменные, которые кто-то потом парсит на чужом сервере.
    const FROZEN = [
      /\/opt\/frostdeploy/,
      /\/var\/lib\/frostdeploy/,
      /\/etc\/frostdeploy/,
      /\bFD_[A-Z_]+/,
    ];
    const offenders = Object.entries(ru)
      .filter(([, v]) => typeof v === 'string')
      .filter(([, v]) => FROZEN.some((re) => re.test(v as string)))
      .map(([k]) => k);
    // Строка, которой ДЕЙСТВИТЕЛЬНО нужен путь на диске, собирается в месте
    // вызова из констант, а не хранится готовой в словаре.
    expect(offenders).toEqual([]);
  });

  it('каждый модуль подключён в хаб — иначе его строки мертвы', () => {
    const modules = readdirSync(I18N_DIR, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.ts') && e.name !== 'index.ts')
      .map((e) => e.name.replace(/\.ts$/, ''));
    const hub = readFileSync(join(I18N_DIR, 'index.ts'), 'utf8');
    for (const name of modules) {
      expect(hub, `модуль ${name}.ts не подключён в index.ts`).toContain(`from './${name}'`);
    }
  });
});
