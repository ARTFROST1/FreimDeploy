import * as React from 'react';
import { cn } from '../../lib/utils';

interface OtpInputProps {
  value: string;
  onChange: (value: string) => void;
  /** Отправить, когда все ячейки заполнены — удобно после вставки/последней цифры. */
  onComplete?: (value: string) => void;
  length?: number;
  disabled?: boolean;
  autoFocus?: boolean;
  'aria-label'?: string;
  /**
   * Ставится на первую ячейку — позволяет связать внешний `<Label
   * htmlFor>` с полем (I10, финальное ревью поставки 3): раньше `htmlFor`
   * указывал на несуществующий id (компонент рендерит шесть `<input>` без
   * `id`), клик по подписи не фокусировал ввод.
   */
  id?: string;
}

/**
 * Ввод одноразового кода отдельными ячейками — по одной цифре в каждой.
 *
 * Одно поле шириной 6 моноширинных символов не сообщает, сколько цифр ждут, и не
 * помогает не сбиться. Разбитый на ячейки ввод — привычная по банкам и Apple
 * форма: сразу видно длину, курсор ведётся сам, вставка целого кода
 * раскладывается по клеткам.
 *
 * Хранит значение снаружи (controlled), внутри — только фокус. Принимает лишь
 * цифры; Backspace на пустой ячейке уводит фокус влево; вставка берёт первые
 * `length` цифр откуда угодно в строке.
 */
export function OtpInput({
  value,
  onChange,
  onComplete,
  length = 6,
  disabled,
  autoFocus,
  'aria-label': ariaLabel,
  id,
}: OtpInputProps) {
  const refs = React.useRef<Array<HTMLInputElement | null>>([]);

  React.useEffect(() => {
    if (autoFocus) refs.current[0]?.focus();
  }, [autoFocus]);

  const digits = value.split('').slice(0, length);

  function setAt(index: number, digit: string) {
    const next = value.split('');
    next[index] = digit;
    const joined = next.join('').replace(/\D/g, '').slice(0, length);
    onChange(joined);
    return joined;
  }

  function handleChange(index: number, raw: string) {
    const digit = raw.replace(/\D/g, '').slice(-1); // последняя введённая цифра
    if (!digit) return;
    const joined = setAt(index, digit);
    if (index < length - 1) refs.current[index + 1]?.focus();
    if (joined.length === length) onComplete?.(joined);
  }

  function handleKeyDown(index: number, e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Backspace') {
      e.preventDefault();
      if (digits[index]) {
        setAt(index, '');
      } else if (index > 0) {
        refs.current[index - 1]?.focus();
        setAt(index - 1, '');
      }
    } else if (e.key === 'ArrowLeft' && index > 0) {
      refs.current[index - 1]?.focus();
    } else if (e.key === 'ArrowRight' && index < length - 1) {
      refs.current[index + 1]?.focus();
    }
  }

  function handlePaste(e: React.ClipboardEvent<HTMLInputElement>) {
    e.preventDefault();
    const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, length);
    if (!pasted) return;
    onChange(pasted);
    const focusAt = Math.min(pasted.length, length - 1);
    refs.current[focusAt]?.focus();
    if (pasted.length === length) onComplete?.(pasted);
  }

  return (
    <div className="flex justify-center gap-2" role="group" aria-label={ariaLabel ?? 'Код'}>
      {Array.from({ length }).map((_, i) => (
        <input
          key={i}
          id={i === 0 ? id : undefined}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="text"
          inputMode="numeric"
          autoComplete={i === 0 ? 'one-time-code' : 'off'}
          maxLength={1}
          value={digits[i] ?? ''}
          disabled={disabled}
          onChange={(e) => handleChange(i, e.target.value)}
          onKeyDown={(e) => handleKeyDown(i, e)}
          onPaste={handlePaste}
          onFocus={(e) => e.target.select()}
          aria-label={`Цифра ${i + 1}`}
          className={cn(
            'h-12 w-11 rounded-md border border-input bg-transparent text-center font-mono text-xl',
            'shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1',
            'focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
          )}
        />
      ))}
    </div>
  );
}
