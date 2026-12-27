import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '../../lib/utils';

const alertVariants = cva(
  'relative w-full rounded-lg border px-4 py-3 text-sm [&>svg+div]:translate-y-[-3px] [&>svg]:absolute [&>svg]:left-4 [&>svg]:top-4 [&>svg]:text-foreground [&>svg~*]:pl-7',
  {
    variants: {
      variant: {
        default: 'bg-background text-foreground',
        // Вариант зовётся `destructive` по канону shadcn, но красится СТАТУСНЫМ
        // токеном, как сосед `warning`, — и это не описка. У алерта нет
        // заливки: `destructive` тут задаёт ТЕКСТ и РАМКУ, а в тёмной теме
        // `--destructive` — тёмно-бордовая заливка #7f1d1d, дававшая 1.97:1 к
        // фону панели (тема тёмная по умолчанию — «Ошибка загрузки» была
        // физически нечитаема). Выбран `--status-error`, а не
        // `--destructive-text`, потому что в панели этот вариант ВСЕГДА
        // сообщает СОСТОЯНИЕ, а не предлагает разрушающее действие: все вызовы
        // — «Ошибка загрузки», «Ошибка загрузки проекта», откатившееся
        // восстановление. Один смысл — один цвет: тот же токен носит и
        // `github-token-banner.tsx`, второй такой же алерт-полоса.
        destructive:
          'border-status-error/50 text-status-error dark:border-status-error [&>svg]:text-status-error',
        warning: 'border-status-warning/50 text-status-warning [&>svg]:text-status-warning',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

const Alert = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement> & VariantProps<typeof alertVariants>
>(({ className, variant, ...props }, ref) => (
  <div ref={ref} role="alert" className={cn(alertVariants({ variant }), className)} {...props} />
));
Alert.displayName = 'Alert';

const AlertTitle = React.forwardRef<HTMLHeadingElement, React.HTMLAttributes<HTMLHeadingElement>>(
  ({ className, ...props }, ref) => (
    <h5
      ref={ref}
      className={cn('mb-1 font-medium leading-none tracking-tight', className)}
      {...props}
    />
  ),
);
AlertTitle.displayName = 'AlertTitle';

const AlertDescription = React.forwardRef<
  HTMLParagraphElement,
  React.HTMLAttributes<HTMLParagraphElement>
>(({ className, ...props }, ref) => (
  <div ref={ref} className={cn('text-sm [&_p]:leading-relaxed', className)} {...props} />
));
AlertDescription.displayName = 'AlertDescription';

export { Alert, AlertTitle, AlertDescription, alertVariants };
