import { BarChart3 } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Card, Skeleton } from '@fd/uikit';
import { fetchProjectTraffic } from '@/api/projects';
import {
  requestsSparkline,
  totalRequests,
  totalBytes,
  errorRate,
  topPathsAcrossWindow,
  formatBytes,
} from '@/lib/traffic-stats';
import { Sparkline } from '@/components/metric-card';
import { cn } from '@/lib/utils';
import { ru, t } from '@/i18n';

/** ROADMAP §3.5: карточка проекта «Трафик, N дней» — спарклайн запросов, трафик, доля 4xx/5xx, топ-5 страниц. */
const WINDOW_DAYS = 7;
/** Порог, с которого доля ошибок подсвечивается как предупреждение — не «правило платформы», просто заметная доля на маленьком сайте. */
const ERROR_RATE_WARNING = 0.05;

export function TrafficCard({ projectId }: { projectId: string }) {
  const { data, isLoading } = useQuery({
    queryKey: ['traffic', projectId, WINDOW_DAYS],
    queryFn: () => fetchProjectTraffic(projectId, WINDOW_DAYS),
    enabled: !!projectId,
  });

  const stats = data?.stats ?? [];

  if (isLoading) {
    return (
      <Card className="p-4">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="mt-4 h-10 w-full" />
      </Card>
    );
  }

  const requests = totalRequests(stats);
  if (requests === 0) {
    return (
      <Card className="flex flex-col items-center justify-center gap-2 p-4 py-10 text-center">
        <BarChart3 className="h-8 w-8 text-muted-foreground/30" />
        <p className="max-w-xs text-sm text-muted-foreground">{t('componentsTrafficEmpty')}</p>
      </Card>
    );
  }

  const rate = errorRate(stats);
  const topPaths = topPathsAcrossWindow(stats);

  return (
    <Card className="p-4">
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <BarChart3 className="h-4 w-4" />
          {ru.componentsTrafficTitle(WINDOW_DAYS)}
        </h2>
        <Sparkline data={requestsSparkline(stats)} className="h-8 w-24 shrink-0" />
      </div>

      <div className="grid grid-cols-2 gap-3 text-sm">
        <div>
          <p className="text-xs text-muted-foreground">{t('componentsTrafficRequests')}</p>
          <p className="font-semibold text-foreground">{requests.toLocaleString('ru-RU')}</p>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">{t('componentsTrafficBytes')}</p>
          <p className="font-semibold text-foreground">{formatBytes(totalBytes(stats))}</p>
        </div>
        <div className="col-span-2">
          <p className="text-xs text-muted-foreground">{t('componentsTrafficErrors')}</p>
          <p
            className={cn(
              'font-semibold',
              rate != null && rate > ERROR_RATE_WARNING ? 'text-status-warning' : 'text-foreground',
            )}
          >
            {rate != null ? `${(rate * 100).toFixed(1)}%` : '—'}
          </p>
        </div>
      </div>

      {topPaths.length > 0 && (
        <div className="mt-4 space-y-1">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t('componentsTrafficTopPaths')}
          </p>
          <ul className="space-y-0.5">
            {topPaths.map((p) => (
              <li key={p.path} className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate font-mono text-muted-foreground">{p.path}</span>
                <span className="shrink-0 text-foreground">{p.count.toLocaleString('ru-RU')}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Ревью fix-wave 1, I3: цифры считаются по хвосту access-лога и
          max()-мержатся между прогонами суточного джоба — растут, но не
          падают, и это не то же самое, что «точный подсчёт». */}
      <p className="mt-4 text-micro text-muted-foreground">{t('componentsTrafficNote')}</p>
    </Card>
  );
}
