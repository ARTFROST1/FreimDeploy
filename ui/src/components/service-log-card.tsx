import { useEffect, useState } from 'react';
import { ChevronDown, Maximize2 } from 'lucide-react';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Card,
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@fd/uikit';
import { StatusBadge } from '@/components/status-badge';
import { DeployLog, type LogLine } from '@/components/deploy-log';
import { cn } from '@/lib/utils';
import { formatDuration } from '@/lib/format';
import { ru } from '@/i18n';

/** `'building'` maps onto `StatusBadge`'s existing animated "в работе"
 * treatment — there's no dedicated "running" entry in the shared status
 * vocabulary, and a service card mid-deploy is exactly what `building`
 * already means everywhere else in the panel. `'cancelled'` (I4, final
 * review) covers a historical deploy the owner cancelled — finished, but
 * neither a success nor an error, same neutral treatment as the page-level
 * "Деплой отменён" banner. */
export type ServiceLogCardStatus = 'building' | 'success' | 'failed' | 'cancelled';

interface ServiceLogCardProps {
  /** Service name, or the project/default label for a single-service deploy. */
  title: string;
  /** Runtime badge (Node/Python/Static) — omitted for the default group,
   * which isn't a real `Service` row. */
  typeLabel?: string;
  lines: LogLine[];
  status: ServiceLogCardStatus;
  isStreaming: boolean;
  durationMs?: number | null;
}

/**
 * One collapsible card per deploy-log service group (Task 5, spec §3.3).
 * The whole point: several services (app + python bots) each get their own
 * fixed-height, internally-scrolling log instead of one flat log that grows
 * the page and buries the others. A card auto-collapses once it finishes
 * successfully; a failed one is forced open so it can't hide the error.
 */
export function ServiceLogCard({
  title,
  typeLabel,
  lines,
  status,
  isStreaming,
  durationMs,
}: ServiceLogCardProps) {
  const [open, setOpen] = useState(() => status !== 'success' && status !== 'cancelled');
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    // A finished, non-error group collapses (success or cancelled — a
    // cancelled deploy isn't an error, same neutral treatment as the
    // page-level banner); a failed one is forced open so it can't hide the
    // error (spec §3.3). `'building'` is left alone — the user's own manual
    // toggle wins while the card is still live.
    if (status === 'success' || status === 'cancelled') setOpen(false);
    else if (status === 'failed') setOpen(true);
  }, [status]);

  return (
    <Card className="overflow-hidden py-0">
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex items-center gap-2 px-4 py-3">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-2 text-left"
              aria-expanded={open}
            >
              <ChevronDown
                className={cn(
                  'size-4 shrink-0 text-muted-foreground transition-transform',
                  !open && '-rotate-90',
                )}
              />
              <span className="truncate font-medium text-foreground">{title}</span>
              {typeLabel && (
                <span className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-micro font-medium text-secondary-foreground">
                  {typeLabel}
                </span>
              )}
            </button>
          </CollapsibleTrigger>

          <StatusBadge status={status} />

          {durationMs != null && (
            <span className="shrink-0 font-mono text-xs text-muted-foreground">
              {formatDuration(durationMs)}
            </span>
          )}

          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="shrink-0"
            aria-label={ru.componentsServiceLogExpandAria(title)}
            onClick={() => setExpanded(true)}
          >
            <Maximize2 />
          </Button>
        </div>

        <CollapsibleContent>
          <div className="px-4 pb-4">
            <DeployLog lines={lines} isStreaming={isStreaming} heightClassName="h-[40vh]" />
          </div>
        </CollapsibleContent>
      </Collapsible>

      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent className="flex h-[85vh] w-[95vw] max-w-5xl flex-col">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              <span className="truncate">{title}</span>
              {typeLabel && (
                <span className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-micro font-medium text-secondary-foreground">
                  {typeLabel}
                </span>
              )}
              <StatusBadge status={status} />
            </DialogTitle>
          </DialogHeader>
          <DeployLog lines={lines} isStreaming={isStreaming} heightClassName="flex-1" />
        </DialogContent>
      </Dialog>
    </Card>
  );
}
