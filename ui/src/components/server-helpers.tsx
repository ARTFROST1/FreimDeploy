import { Copy } from 'lucide-react';
import type { ServerScan } from '@fd/shared';
import { wildcardRecordFor } from '@fd/shared';

import type { ServerDomainCheck, ServerWithCount } from '@/api/servers';
import { Badge, Button, Label } from '@fd/uikit';
import { copyWithToast } from '@/components/copy-to-clipboard';
import { ru, t } from '@/i18n';

// ---------------------------------------------------------------------------

export const STATUS_LABEL: Record<ServerWithCount['status'], string> = {
  provisioning: t('platformServersStatusProvisioning'),
  online: t('platformServersStatusOnline'),
  unreachable: t('platformServersStatusUnreachable'),
  disabled: t('platformServersStatusDisabled'),
};

// Локальный вокабуляр (online/unreachable/provisioning/disabled) не пересекается
// со глобальным status-enum @/components/status-badge, поэтому переиспользуем
// не сам компонент, а его формулу (текст цветом статуса, фон 12%, пилюля).
// Имя — не `StatusBadge`, чтобы не затенять глобальный (см. project-domain.tsx).
export function ServerStatusBadge({ status }: { status: ServerWithCount['status'] }) {
  const tone =
    status === 'online'
      ? 'bg-status-success/12 text-status-success'
      : status === 'unreachable'
        ? 'bg-status-error/12 text-status-error'
        : 'bg-status-warning/12 text-status-warning';
  return (
    <Badge variant="outline" className={`border-0 font-normal ${tone}`}>
      {STATUS_LABEL[status]}
    </Badge>
  );
}

export function CopyField({
  label,
  value,
  mono = true,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="space-y-1.5">
      <Label className="text-xs text-muted-foreground">{label}</Label>
      <div className="flex items-start gap-2">
        <code
          className={`flex-1 overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-muted px-3 py-2 text-xs ${mono ? 'font-mono' : ''}`}
        >
          {value}
        </code>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="shrink-0"
          // Кнопка без текста — без имени скринридер читает её как «кнопка».
          // Подпись берётся у поля, чтобы «скопировать» не повторялось трижды
          // подряд без указания, что именно.
          aria-label={ru.platformServersCopyAria(label)}
          onClick={() => void copyWithToast(value)}
        >
          <Copy className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}

export function parseStoredScan(raw: string | null): ServerScan | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ServerScan;
  } catch {
    return null;
  }
}

/**
 * Итог проверки зоны. Три исхода вместо двух, и средний — главный: имя
 * отвечает, но НЕ ЭТИМ сервером. Значит записи `*.<зона>` нет и отвечает
 * wildcard уровнем выше — состояние, которое выглядит рабочим и потому опаснее
 * прямого отсутствия записи.
 */
/**
 * Ровно та строка, которую владелец вобьёт у регистратора, — и ничего больше.
 *
 * Три поля вместо фразы: у регистратора именно эти три поля и есть, и
 * сопоставлять предложение с формой глазами не нужно. Апекс подписан отдельно,
 * потому что «Имя: *.s157» без ответа «в какой зоне» — половина инструкции.
 */
export function ZoneRecord({ zone, ip }: { zone: string; ip: string | null }) {
  const record = wildcardRecordFor(zone, ip ?? '');
  if (!record) return null;
  return (
    <div className="space-y-1 rounded-md border border-border bg-muted/40 p-2.5 text-xs">
      <p className="text-muted-foreground">{ru.platformServersDomainRecordTitle(record.apex!)}</p>
      <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
        <span className="text-muted-foreground">{t('platformSettingsDnsColType')}</span>
        <code className="font-mono">{record.type}</code>
        <span className="text-muted-foreground">{t('platformSettingsDnsColName')}</span>
        <code className="font-mono">{record.name}</code>
        <span className="text-muted-foreground">{t('platformSettingsDnsColValue')}</span>
        <code className="font-mono">{record.value}</code>
      </div>
    </div>
  );
}

export function DomainCheckNote({ check }: { check: ServerDomainCheck }) {
  if (check.ok && check.zone) {
    return (
      <p className="text-xs text-status-success">{ru.platformServersDomainCheckOk(check.zone)}</p>
    );
  }
  if (check.reason === 'no-ip') {
    return <p className="text-xs text-muted-foreground">{t('platformServersDomainCheckNoIp')}</p>;
  }
  if (check.reason === 'wrong-ip' && check.zone && check.actualIp && check.expectedIp) {
    return (
      <p className="text-xs text-status-warning">
        {ru.platformServersDomainCheckWrong(check.zone, check.actualIp, check.expectedIp)}
      </p>
    );
  }
  if (check.zone) {
    return (
      <p className="text-xs text-status-warning">{ru.platformServersDomainCheckNone(check.zone)}</p>
    );
  }
  return null;
}
