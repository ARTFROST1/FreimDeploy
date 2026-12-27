import { Link } from 'react-router';
import { Globe, Gauge, ChevronRight } from 'lucide-react';
import type { Service } from '@fd/shared';
import { Card, Badge } from '@fd/uikit';
import { cn } from '@/lib/utils';
import {
  STATUS_COLORS,
  SERVICE_RUNTIME_COLORS,
  SERVICE_RUNTIME_LABELS,
  SERVICE_ROLE_LABELS,
} from '@/lib/constants';

interface ServiceCardProps {
  projectId: string;
  service: Service;
  /**
   * Single-service projects render a compact inline row instead of a grid
   * card — the section should look almost like today for the common case
   * (spec §9.5), not force a click-through to see one service's status.
   */
  compact?: boolean;
}

function ServiceBadges({ service }: { service: Service }) {
  return (
    <>
      <Badge
        variant="outline"
        className={cn('border-0 px-1.5 py-0 font-normal', SERVICE_RUNTIME_COLORS[service.runtime])}
      >
        {SERVICE_RUNTIME_LABELS[service.runtime]}
      </Badge>
      {service.runtime !== 'static' && (
        <Badge
          variant="outline"
          className="border-0 bg-muted px-1.5 py-0 font-normal text-muted-foreground"
        >
          {SERVICE_ROLE_LABELS[service.role]}
        </Badge>
      )}
    </>
  );
}

export function ServiceCard({ projectId, service, compact }: ServiceCardProps) {
  const statusKey = service.status as keyof typeof STATUS_COLORS;
  const dotColor = STATUS_COLORS[statusKey] ?? 'bg-status-idle';
  const address =
    service.role === 'web' ? (service.domain ?? (service.port ? `:${service.port}` : null)) : null;
  const limits = [service.memMax, service.cpuQuota].filter(Boolean).join(' · ');
  const to = `/projects/${projectId}/services/${service.name}`;

  if (compact) {
    return (
      <Link
        to={to}
        className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-border bg-card px-4 py-3 transition-colors hover:bg-muted/50"
      >
        <span className={cn('h-2.5 w-2.5 shrink-0 rounded-full', dotColor)} />
        <span className="font-medium text-foreground">{service.name}</span>
        <div className="flex items-center gap-1.5">
          <ServiceBadges service={service} />
        </div>
        {address && (
          <span className="flex items-center gap-1 text-sm text-muted-foreground">
            <Globe className="h-3.5 w-3.5" />
            {address}
          </span>
        )}
        {limits && (
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <Gauge className="h-3.5 w-3.5" />
            {limits}
          </span>
        )}
        <ChevronRight className="ml-auto h-4 w-4 shrink-0 text-muted-foreground" />
      </Link>
    );
  }

  return (
    <Link to={to} className="block">
      <Card className="space-y-2 p-4 transition-colors hover:border-accent/40">
        <div className="flex items-center gap-2">
          <span className={cn('h-2.5 w-2.5 shrink-0 rounded-full', dotColor)} />
          <span className="truncate font-semibold text-foreground">{service.name}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <ServiceBadges service={service} />
        </div>
        {address && (
          <div className="flex items-center gap-1 text-sm text-muted-foreground">
            <Globe className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{address}</span>
          </div>
        )}
        {limits && (
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <Gauge className="h-3.5 w-3.5 shrink-0" />
            {limits}
          </div>
        )}
      </Card>
    </Link>
  );
}
