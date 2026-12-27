import { STATUS_BG_COLORS, STATUS_COLORS, STATUS_TEXT_COLORS } from '@/lib/constants';
import { StatusIcon } from '@/components/status-icon';
import { cn } from '@/lib/utils';
import { t } from '@/i18n';

type Status = keyof typeof STATUS_COLORS;

/**
 * Единая формула статус-бэйджа волны редизайна (§1.5 дизайн-спеки):
 * текст цветом статуса, фон = тот же цвет 12% прозрачности, без рамки,
 * пилюля. Пять смысловых состояний (готово / сборка / внимание / ошибка /
 * простой) покрывают весь набор строковых статусов проекта/деплоя/сервиса.
 *
 * Слева — не плоская точка, а значок в идиоме GitHub Actions
 * (`status-icon.tsx`): силуэт кодирует статус наравне с цветом.
 */
const STATUS_LABELS: Record<Status, string> = {
  active: t('componentsStatusActive'),
  success: t('componentsStatusSuccess'),
  deploying: t('componentsStatusDeploying'),
  building: t('componentsStatusBuilding'),
  queued: t('componentsStatusQueued'),
  error: t('componentsStatusError'),
  failed: t('componentsStatusFailed'),
  warning: t('componentsStatusWarning'),
  created: t('componentsStatusCreated'),
  stopped: t('componentsStatusStopped'),
  idle: t('componentsStatusIdle'),
  cancelled: t('componentsStatusCancelled'),
};

interface StatusBadgeProps {
  status: string;
  className?: string;
}

export function StatusBadge({ status, className }: StatusBadgeProps) {
  const key = status as Status;
  const label = STATUS_LABELS[key] ?? status;
  const textColor = (STATUS_TEXT_COLORS as Record<string, string>)[key] ?? 'text-status-idle';
  const bgColor = (STATUS_BG_COLORS as Record<string, string>)[key] ?? 'bg-status-idle/12';

  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium',
        bgColor,
        textColor,
        className,
      )}
    >
      <StatusIcon status={status} />
      {label}
    </span>
  );
}
