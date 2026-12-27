import { useMemo, useState } from 'react';
import { Check, ChevronsUpDown, Loader2, PenLine } from 'lucide-react';

import {
  Button,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@fd/uikit';
import { cn } from '@/lib/utils';
import {
  comboboxDisplayLabel,
  filterComboboxOptions,
  manualComboboxEntry,
  type ComboboxOption,
} from '@/lib/combobox';
import { ru, t } from '@/i18n';

export interface SearchComboboxProps {
  id?: string;
  /** Текущее значение поля — не обязано быть из списка (ручной ввод). */
  value: string;
  onChange: (value: string) => void;
  options: ComboboxOption[];
  /** Подпись кнопки, когда значения ещё нет. */
  placeholder?: string;
  /** Подпись строки поиска внутри выпадашки. */
  searchPlaceholder?: string;
  /** Что написать, когда ни одна строка не подошла И ручной ввод не предлагается. */
  emptyText?: string;
  /** Список ещё грузится — кнопка живая (ручной ввод обязан работать), рядом спиннер. */
  loading?: boolean;
  /**
   * Почему списка нет (App не установлен, GitHub не ответил) — строкой под
   * поиском. Пустой список без объяснения читается как «репозиториев нет».
   */
  unavailableNote?: string;
  disabled?: boolean;
  className?: string;
}

/**
 * Комбобокс с поиском по мере ввода и СОХРАНЁННЫМ ручным вводом
 * (ROADMAP §3.26 + §3.28).
 *
 * Тонкая половина: вся логика — в чистом `ui/src/lib/combobox.ts` (инвариант 5
 * карты `docs/map/ui.md`). Собран на тех же примитивах, что и остальная панель:
 * `Popover` + `cmdk`-`Command` из `@fd/uikit` — то же семейство, что у
 * ⌘K-палитры (`ui/src/components/command-palette.tsx`), второй визуальной
 * идиомы не заводим.
 *
 * `shouldFilter={false}` намеренно: отбором занимается `filterComboboxOptions`,
 * а не встроенный fuzzy-скоринг cmdk. Иначе правило «взять как есть» пришлось
 * бы прятать от того же фильтра — а это единственный пункт, который обязан
 * оставаться на экране ровно тогда, когда не подошло НИЧЕГО.
 */
export function SearchCombobox({
  id,
  value,
  onChange,
  options,
  placeholder = t('componentsComboboxPlaceholder'),
  searchPlaceholder = t('componentsComboboxSearchPlaceholder'),
  emptyText = t('componentsNothingFound'),
  loading,
  unavailableNote,
  disabled,
  className,
}: SearchComboboxProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');

  const { visible, hidden } = useMemo(
    () => filterComboboxOptions(options, query),
    [options, query],
  );
  const manual = useMemo(() => manualComboboxEntry(query, options), [query, options]);
  const display = comboboxDisplayLabel(value, options);

  const pick = (next: string) => {
    onChange(next);
    setQuery('');
    setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery('');
      }}
    >
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          disabled={disabled}
          className={cn('w-full justify-between font-normal', className)}
        >
          <span
            className={cn(
              'min-w-0 truncate',
              !display && 'text-muted-foreground',
              display && !display.known && 'font-mono text-xs',
            )}
          >
            {display ? display.label : placeholder}
          </span>
          {loading ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin opacity-50" />
          ) : (
            <ChevronsUpDown className="h-4 w-4 shrink-0 opacity-50" />
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[--radix-popover-trigger-width] p-0"
        onOpenAutoFocus={(e) => {
          // Radix уводит фокус на контент, cmdk — на свой input; без этого
          // первый набранный символ иногда уходил в никуда.
          e.preventDefault();
        }}
      >
        <Command shouldFilter={false}>
          <CommandInput
            value={query}
            onValueChange={setQuery}
            placeholder={searchPlaceholder}
            autoFocus
          />
          <CommandList>
            {visible.length === 0 && !manual && <CommandEmpty>{emptyText}</CommandEmpty>}

            {visible.length > 0 && (
              <CommandGroup>
                {visible.map((option) => (
                  <CommandItem
                    key={option.value}
                    value={option.value}
                    onSelect={() => pick(option.value)}
                  >
                    <Check
                      className={cn(
                        'mr-2 h-4 w-4 shrink-0',
                        option.value === value ? 'opacity-100' : 'opacity-0',
                      )}
                    />
                    <span className="min-w-0 truncate">{option.label}</span>
                    {option.hint && (
                      <span className="ml-auto pl-2 text-xs text-muted-foreground">
                        {option.hint}
                      </span>
                    )}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}

            {/* Ручной ввод — не запасной выход, а равноправный пункт:
                репозиторий вне установки App, не-GitHub хостинг, ветка,
                которой ещё нет. */}
            {manual && (
              <CommandGroup heading={t('componentsComboboxManualHeading')}>
                <CommandItem value={`__manual__:${manual}`} onSelect={() => pick(manual)}>
                  <PenLine className="mr-2 h-4 w-4 shrink-0" />
                  <span className="min-w-0 truncate font-mono text-xs">{manual}</span>
                </CommandItem>
              </CommandGroup>
            )}
          </CommandList>

          {(hidden > 0 || unavailableNote) && (
            <div className="border-t border-border px-3 py-2 text-micro text-muted-foreground">
              {hidden > 0
                ? ru.componentsComboboxTruncated(visible.length, hidden)
                : unavailableNote}
            </div>
          )}
        </Command>
      </PopoverContent>
    </Popover>
  );
}
