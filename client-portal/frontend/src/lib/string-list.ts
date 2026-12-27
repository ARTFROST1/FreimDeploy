/**
 * Список строк в форме редактора — чистая логика без React и без DOM
 * (CI-ловушка: юнит-тесты фронта идут до установки фронтовых зависимостей).
 *
 * Массив строк редактируется одной `<textarea>`, где строка = пункт. Отсюда
 * два следствия, пойманных на живом прогоне 2026-08-30 (CMS-F10):
 *
 *  - лишний перевод строки молча превращается в ПУСТОЙ пункт, и на сайте
 *    появляется пустая строчка списка — владелец об этом не узнает до
 *    публикации (схема сайта не требует `minLength` у элементов);
 *  - сколько пунктов вообще можно, нигде не написано: владелец не понял, что
 *    «Факты под заголовком» — это список на 1–3 пункта, и удивился отказу.
 *
 * Поэтому пустые строки в значение не попадают, а лимиты показываются рядом с
 * полем ДО попытки сохранить.
 */

/** Текст `<textarea>` → массив пунктов: пустые строки пунктами не считаются. */
export function linesToItems(text: string): string[] {
  return text.split('\n').filter((line) => line.trim() !== '');
}

/** Массив пунктов → текст `<textarea>`. */
export function itemsToLines(value: unknown): string {
  return Array.isArray(value) ? (value as string[]).join('\n') : '';
}

/** Русское склонение «пункт / пункта / пунктов». */
function pluralItems(n: number): string {
  const mod100 = Math.abs(n) % 100;
  const mod10 = mod100 % 10;
  if (mod100 >= 11 && mod100 <= 14) return 'пунктов';
  if (mod10 === 1) return 'пункт';
  if (mod10 >= 2 && mod10 <= 4) return 'пункта';
  return 'пунктов';
}

/**
 * Подпись под полем: сколько пунктов сейчас и сколько можно.
 *
 * `null`, когда лимитов нет и считать нечего, — лишняя строка под каждым
 * полем зашумляет форму сильнее, чем помогает.
 */
export function itemsHint(count: number, minItems?: number, maxItems?: number): string | null {
  const now = `${count} ${pluralItems(count)}`;
  if (minItems !== undefined && maxItems !== undefined) {
    return minItems === maxItems
      ? `${now} — нужно ровно ${maxItems}`
      : `${now} — можно от ${minItems} до ${maxItems}`;
  }
  if (maxItems !== undefined) return `${now} — не больше ${maxItems}`;
  if (minItems !== undefined) return `${now} — нужно хотя бы ${minItems}`;
  return null;
}

/**
 * Подпись поля-списка строк вместе с пояснением «(по строке на пункт)».
 *
 * CMS-F22: пояснение дописывалось безусловно, а часть подписей в схеме уже
 * кончается тем же самым — выходило «Особенности (по строке) (по строке на
 * пункт)». Сравниваем без учёта регистра и лишних пробелов: интересует смысл
 * («по строке» уже сказано), а не точное совпадение формулировки.
 */
export function withPerLineSuffix(label: string, suffix: string): string {
  return /\(\s*по\s+строке/i.test(label) ? label : `${label}${suffix}`;
}
