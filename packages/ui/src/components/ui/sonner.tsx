import { Toaster as Sonner, type ToasterProps } from 'sonner';

/**
 * Обёртка над `sonner` на семантических токенах пакета — тема передаётся
 * снаружи (light/dark/system), сама тема не подписывается на useTheme, чтобы
 * не тянуть лишнюю зависимость в примитив.
 */
function Toaster({ theme = 'system', ...props }: ToasterProps) {
  return (
    <Sonner
      theme={theme}
      className="toaster group"
      toastOptions={{
        classNames: {
          toast:
            'group toast group-[.toaster]:bg-popover group-[.toaster]:text-popover-foreground group-[.toaster]:border-border group-[.toaster]:shadow-lg group-[.toaster]:rounded-lg',
          description: 'group-[.toast]:text-muted-foreground',
          actionButton: 'group-[.toast]:bg-primary group-[.toast]:text-primary-foreground',
          cancelButton: 'group-[.toast]:bg-secondary group-[.toast]:text-secondary-foreground',
        },
      }}
      {...props}
    />
  );
}

export { Toaster };
