import { useQuery } from '@tanstack/react-query';
import { Server } from 'lucide-react';
import { fetchSystemMetrics } from '@/api/system';
import { CardSkeleton } from './settings-card-skeleton';
import { Card, CardHeader, CardContent, CardTitle, CardDescription } from '@fd/uikit';
import { ru, t } from '@/i18n';

function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  return ru.platformSettingsUptime(days, hours);
}

export function ServerSection() {
  const { data: metrics, isLoading: metricsLoading } = useQuery({
    queryKey: ['system'],
    queryFn: fetchSystemMetrics,
  });

  if (metricsLoading) {
    return <CardSkeleton />;
  }

  const rows: { label: string; value: string }[] = [
    { label: t('platformSettingsServerNode'), value: metrics?.nodeVersion || '—' },
    { label: t('platformSettingsServerOs'), value: metrics?.platform || '—' },
    {
      label: t('platformSettingsServerUptime'),
      value: metrics ? formatUptime(metrics.uptime) : '—',
    },
    { label: t('platformSettingsServerPorts'), value: '4321–4399' },
  ];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Server className="size-4" />
          {t('platformSettingsServerTitle')}
        </CardTitle>
        <CardDescription>{t('platformSettingsServerHint')}</CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="space-y-3">
          {rows.map((row) => (
            <div key={row.label} className="flex items-center justify-between text-sm">
              <dt className="text-muted-foreground">{row.label}</dt>
              <dd className="font-medium font-mono">{row.value}</dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}
