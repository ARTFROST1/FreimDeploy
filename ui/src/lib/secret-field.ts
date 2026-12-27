/**
 * Подписи вокруг НЕОБЯЗАТЕЛЬНОГО секрета в настройках (QA F-16).
 *
 * После удаления GitHub PAT поле показывало прочерк, а кнопка рядом —
 * «Изменить»: менять нечего, там добавляют. Домен платформы этот разбор уже
 * делал (`isIp ? 'Добавить домен' : 'Обновить'`), но правилом это не было — и
 * следующее поле повторило ошибку. Теперь правило одно на всех.
 */

/** Кнопка рядом с текущим значением: есть что менять — «Изменить». */
export function secretEditLabel(stored: boolean): string {
  return stored ? 'Изменить' : 'Добавить';
}

/** Кнопка отправки формы: `noun` — короткое имя секрета («PAT»). */
export function secretSubmitLabel(stored: boolean, noun: string): string {
  return `${stored ? 'Обновить' : 'Сохранить'} ${noun}`;
}

/** Подпись поля ввода: «Новый …» уместно только когда старый есть. */
export function secretFieldLabel(stored: boolean, name: string): string {
  return stored ? `Новый ${name}` : name;
}
