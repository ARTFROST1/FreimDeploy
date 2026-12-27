/**
 * Копирование в буфер обмена (ROADMAP §6.20б).
 *
 * `navigator.clipboard` существует ТОЛЬКО в защищённом контексте: HTTPS либо
 * `localhost`. Панель штатно живёт на HTTPS, но есть промежуток, когда это не
 * так и он приходится ровно на самые важные кнопки копирования: домен ещё не
 * задан или сертификат ещё не выпущен, владелец открыл панель по SSH-туннелю на
 * `127.0.0.1:9000` (это `localhost`, тут всё в порядке) — или по plain HTTP на
 * IP сервера, и вот там `navigator.clipboard` попросту `undefined`. Кнопка
 * молча не срабатывала: `void navigator.clipboard.writeText(...)` бросал
 * TypeError, который никто не ловил, а тост «Скопировано» рисовался следующей
 * строкой безусловно. То есть панель говорила «скопировано» ровно тогда, когда
 * не скопировала: DNS-записи для регистратора, одноразовый пароль аккаунта,
 * `DATABASE_URL`.
 *
 * Три ступени, от лучшего к худшему:
 *
 *  1. `navigator.clipboard.writeText` — если он есть и не отказал;
 *  2. `document.execCommand('copy')` через скрытую textarea — устаревший, но
 *     работающий и в незащищённом контексте способ, и именно он превращает
 *     «не сработало» в «сработало» для plain-HTTP-доступа;
 *  3. честный отказ — значение показывается тостом, чтобы его можно было
 *     выделить и скопировать руками.
 *
 * Тексты и тон — `copyFeedback`, чистая функция: тост про неудачу обязан
 * НАЗЫВАТЬ значение, иначе «не удалось скопировать» бесполезно.
 */

export type CopyOutcome = 'copied' | 'unavailable';

/** Ступень 2: та же операция, но через выделение в скрытом поле. */
function copyByExecCommand(value: string): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const area = document.createElement('textarea');
    area.value = value;
    // `readOnly` + позиционирование за экраном: поле не должно ни мигать, ни
    // прокручивать страницу к себе, ни принимать ввод.
    area.readOnly = true;
    area.setAttribute('aria-hidden', 'true');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export async function copyToClipboard(value: string): Promise<CopyOutcome> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return 'copied';
    }
  } catch {
    // Разрешение не выдано или контекст незащищённый — не отказ, а повод
    // попробовать вторым способом.
  }
  return copyByExecCommand(value) ? 'copied' : 'unavailable';
}

export interface CopyFeedback {
  tone: 'success' | 'warning';
  title: string;
  /** Значение для ручного выделения; `undefined`, когда копирование удалось. */
  description?: string;
}

export function copyFeedback(outcome: CopyOutcome, value: string): CopyFeedback {
  if (outcome === 'copied') return { tone: 'success', title: 'Скопировано' };
  return {
    tone: 'warning',
    title: 'Браузер не дал скопировать — выделите значение вручную',
    // Без самого значения отказ бесполезен: копировать нечего.
    description: value,
  };
}
