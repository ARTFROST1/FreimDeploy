import { useState, type ReactNode } from 'react';
import { HelpCircle, ChevronDown } from 'lucide-react';
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@fd/uikit';
import { cn } from '@/lib/utils';
import { t } from '@/i18n';

/**
 * Collapsible on-screen guide. Sits under the main content of a page and
 * explains, step by step, what to do here. Collapsed by default so it
 * doesn't clutter the screen for someone who already knows the flow.
 */
export function HelpNote({
  title = t('componentsHelpNoteTitle'),
  children,
  defaultOpen = false,
}: {
  title?: string;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="rounded-lg border border-border/60 bg-muted/30"
    >
      <CollapsibleTrigger className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm font-medium text-muted-foreground transition-colors hover:text-foreground">
        <HelpCircle className="h-4 w-4 shrink-0" />
        <span className="flex-1">{title}</span>
        <ChevronDown
          className={cn('h-4 w-4 shrink-0 transition-transform', open && 'rotate-180')}
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2 px-4 pb-4 pt-1 text-sm text-muted-foreground [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:text-xs [&_ol]:ml-4 [&_ol]:list-decimal [&_ol]:space-y-1.5 [&_strong]:text-foreground">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}
