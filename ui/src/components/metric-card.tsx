import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Area, AreaChart } from 'recharts';
import { Card } from '@fd/uikit';
// Отдельный подпуть, а не барреловый `@fd/uikit` (ревью §2.2, задача 2
// волны «Скорость и палец»): `chart.tsx` тянет recharts, и держать его вне
// главного барреля (`export *`) — гигиена API, а не сам фикс утечки на
// /login (та была в манифесте `manualChunks`, `ui/vite.config.ts`). Подпуть
// `@fd/uikit/chart` (packages/ui/package.json → exports) держит эту
// зависимость только у тех, кто её реально импортирует.
import { ChartContainer, type ChartConfig } from '@fd/uikit/chart';
import { cn } from '@/lib/utils';

const SPARKLINE_CONFIG: ChartConfig = { value: { color: 'var(--color-chart-1)' } };

/**
 * Спарклайн тайла (§3.1 дизайн-спеки): Recharts через `ChartContainer` из
 * `@fd/uikit`, один ряд цвета `--color-chart-1`, без осей/сетки/легенды/
 * тултипа, высота 40. `data` — просто ряд чисел (агрегат уже посчитан
 * чистым хелпером в `ui/src/lib/dashboard-stats.ts`), индекс — ось X.
 */
export function Sparkline({ data, className }: { data: number[]; className?: string }) {
  const points = data.map((value, i) => ({ i, value }));

  return (
    <ChartContainer config={SPARKLINE_CONFIG} className={cn('aspect-auto', className)}>
      <AreaChart data={points} margin={{ top: 4, right: 1, bottom: 1, left: 1 }}>
        <Area
          type="monotone"
          dataKey="value"
          stroke="var(--color-chart-1)"
          fill="var(--color-chart-1)"
          fillOpacity={0.16}
          strokeWidth={1.5}
          dot={false}
          isAnimationActive={false}
        />
      </AreaChart>
    </ChartContainer>
  );
}

interface MetricCardProps {
  icon: LucideIcon;
  label: string;
  /**
   * Обычно строка. `ReactNode` — потому что тайлу состояния нужен значок
   * статуса перед числом: силуэт кодирует состояние наравне с цветом
   * (спека редизайна §1.5), а раньше тайл умел только текст.
   */
  value: ReactNode;
  /** Строка под значением: чем именно измерено. Опущено — тайл как раньше. */
  hint?: ReactNode;
  /** Ряд чисел для спарклайна справа; опущено/пусто — спарклайна нет. */
  sparkline?: number[];
  className?: string;
}

export function MetricCard({
  icon: Icon,
  label,
  value,
  hint,
  sparkline,
  className,
}: MetricCardProps) {
  const hasSparkline = sparkline !== undefined && sparkline.length > 1;

  return (
    <Card className={cn('flex items-center justify-between gap-4 p-4', className)}>
      <div className="min-w-0">
        <div className="flex items-center gap-2 text-muted-foreground">
          <Icon className="h-4 w-4" />
          <span className="text-xs text-muted-foreground">{label}</span>
        </div>
        <div className="mt-1 text-2xl font-semibold tracking-tight">{value}</div>
        {hint !== undefined && (
          <p className="mt-0.5 truncate text-xs text-muted-foreground">{hint}</p>
        )}
      </div>
      {hasSparkline && <Sparkline data={sparkline} className="h-10 w-20 shrink-0" />}
    </Card>
  );
}
