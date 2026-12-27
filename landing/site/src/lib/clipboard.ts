/**
 * Копирование в буфер + подтверждение на кнопке.
 *
 * ЗАЧЕМ ОТДЕЛЬНЫЙ МОДУЛЬ. Копируют две разные вещи в двух местах страницы:
 * блок установки (команда из `<pre>`) и кнопка «Скопировать для AI» (промпт
 * из конфига). Пока обе логики жили каждая в своём `<script>`, они разъезжались
 * по мелочам — длительность подтверждения, наличие фолбэка, поведение при
 * повторном клике, — и посетитель видел два разных отклика на одно и то же
 * действие.
 */

/**
 * `navigator.clipboard` доступен только в защищённом контексте (https или
 * localhost). Фолбэк через скрытое поле и `execCommand` работает и без него —
 * метод объявлен устаревшим, но живой во всех браузерах и здесь единственный,
 * который спасает страницу, открытую по http.
 */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

/** Сколько держится надпись «Скопировано». */
const FLASH_MS = 1900;

/**
 * Подтверждение на самой кнопке, а не тостом: нажатие и отклик оказываются в
 * одной точке экрана, и посетителю не приходится искать глазами, сработало ли.
 *
 * Таймер живёт на элементе, а не в замыкании: без этого второй клик до
 * истечения первого возвращал бы старую подпись раньше срока.
 */
export function flashCopied(btn: HTMLElement, idle: string, done: string): void {
  const el = btn as HTMLElement & { __copyTimer?: number };
  if (el.__copyTimer) window.clearTimeout(el.__copyTimer);

  btn.textContent = done;
  btn.setAttribute('data-done', '');
  el.__copyTimer = window.setTimeout(() => {
    btn.textContent = idle;
    btn.removeAttribute('data-done');
    el.__copyTimer = undefined;
  }, FLASH_MS);
}
