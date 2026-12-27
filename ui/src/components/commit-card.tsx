import { Play, Check, RotateCcw } from 'lucide-react';
import { Button } from '@fd/uikit';
import { StatusBadge } from '@/components/status-badge';
import { cn } from '@/lib/utils';
import { formatRelativeTime, shortSha, truncate } from '@/lib/format';
import { t } from '@/i18n';

interface CommitCardProps {
  commit: { sha: string; message: string; author: string; date: string };
  isCurrent: boolean;
  isDeploying: boolean;
  onDeploy: (sha: string) => void;
  deployStatus?: string;
  hasSuccessfulDeploy?: boolean;
  onRollback?: (sha: string) => void;
}

export function CommitCard({
  commit,
  isCurrent,
  isDeploying,
  onDeploy,
  deployStatus,
  hasSuccessfulDeploy,
  onRollback,
}: CommitCardProps) {
  return (
    <div
      className={cn(
        'flex items-center gap-3 rounded-lg border border-border px-4 py-3 transition-colors',
        isCurrent ? 'bg-accent/20 border-accent/40' : 'bg-card hover:bg-muted/50',
      )}
    >
      {/* Status dot */}
      <span
        className={cn(
          'h-2.5 w-2.5 shrink-0 rounded-full',
          isCurrent ? 'bg-status-success' : deployStatus ? 'bg-status-building' : 'bg-status-idle',
        )}
      />

      {/* Commit info */}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="font-mono text-xs text-muted-foreground">{shortSha(commit.sha)}</span>
          {deployStatus && !isCurrent && <StatusBadge status={deployStatus} />}
          <span className="truncate text-sm text-foreground">{truncate(commit.message, 60)}</span>
        </div>
        <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
          <span>@{commit.author}</span>
          <span>·</span>
          <span>{formatRelativeTime(commit.date)}</span>
        </div>
      </div>

      {/* Action */}
      <div className="shrink-0">
        {isCurrent ? (
          <span className="inline-flex items-center gap-1 text-xs font-medium text-status-success">
            <Check className="h-3.5 w-3.5" />
            {t('componentsCommitCurrent')}
          </span>
        ) : hasSuccessfulDeploy && onRollback ? (
          <Button
            variant="outline"
            size="sm"
            disabled={isDeploying}
            onClick={() => onRollback(commit.sha)}
            className="gap-1 border-status-warning/40 text-status-warning hover:bg-status-warning/10"
          >
            <RotateCcw className="h-3 w-3" />
            {t('componentsCommitRollback')}
          </Button>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={isDeploying}
            onClick={() => onDeploy(commit.sha)}
            className="gap-1"
          >
            <Play className="h-3 w-3" />
            {t('componentsCommitDeploy')}
          </Button>
        )}
      </div>
    </div>
  );
}
