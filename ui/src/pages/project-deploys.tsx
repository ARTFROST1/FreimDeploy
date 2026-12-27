import { useState } from 'react';
import { useParams, useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Rocket, Timer, GitCommit } from 'lucide-react';

import { fetchDeployments } from '@/api/deploys';
import { StatusBadge } from '@/components/status-badge';
import {
  Badge,
  Button,
  Card,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@fd/uikit';
import { formatRelativeTime, formatDuration, shortSha, truncate } from '@/lib/format';
import { ru, t } from '@/i18n';

const PER_PAGE = 15;

const TRIGGER_LABELS: Record<string, string> = {
  manual: t('projectsDeploysTriggerManual'),
  webhook: t('projectsDeploysTriggerWebhook'),
  rollback: t('projectsDeploysTriggerRollback'),
  cli: t('projectsDeploysTriggerCli'),
};

function SkeletonRows() {
  return Array.from({ length: 6 }).map((_, i) => (
    <TableRow key={i}>
      <TableCell>
        <Skeleton className="h-4 w-24" />
      </TableCell>
      <TableCell>
        <Skeleton className="h-4 w-16" />
      </TableCell>
      <TableCell>
        <Skeleton className="h-4 w-48" />
      </TableCell>
      <TableCell>
        <Skeleton className="h-5 w-20" />
      </TableCell>
      <TableCell>
        <Skeleton className="h-4 w-14" />
      </TableCell>
      <TableCell>
        <Skeleton className="h-5 w-16" />
      </TableCell>
    </TableRow>
  ));
}

export default function ProjectDeploysPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [page, setPage] = useState(1);

  const { data, isLoading } = useQuery({
    queryKey: ['deployments', id, page],
    queryFn: () => fetchDeployments(id!, page, PER_PAGE),
    enabled: !!id,
  });

  const deploys = data?.items ?? [];
  const totalPages = data?.totalPages ?? 1;
  const isEmpty = !isLoading && deploys.length === 0;

  return (
    <div className="space-y-6">
      {/* Meta */}
      {data && (
        <p className="text-xs text-muted-foreground">{ru.projectsDeploysTotal(data.total)}</p>
      )}

      {/* Table */}
      {isEmpty ? (
        // Пустое состояние вынесено из таблицы наружу — общая для обеих
        // раскладок карточка, не завязанная на число колонок.
        <Card className="flex flex-col items-center gap-3 py-10 text-center text-muted-foreground">
          <Rocket className="h-10 w-10 opacity-20" />
          <div>
            <p className="font-medium">{t('projectsNoDeploysYet')}</p>
            <p className="text-xs">{t('projectsDeploysEmptyHint')}</p>
          </div>
        </Card>
      ) : (
        <>
          {/* Шесть колонок с фиксированной шириной ниже md не влезали в
              375px и превращали таблицу в горизонтальный скролл внутри
              вертикально скроллящейся страницы. Ниже md — те же деплои
              карточками, таблица остаётся прежней для md и выше. */}
          <Card className="hidden overflow-hidden md:block">
            <Table>
              <TableHeader>
                <TableRow className="border-border/60 hover:bg-transparent">
                  <TableHead className="w-[140px]">{t('projectsDeploysColDate')}</TableHead>
                  <TableHead className="w-[100px]">{t('projectsDeploysColSha')}</TableHead>
                  <TableHead>{t('projectsDeploysColCommit')}</TableHead>
                  <TableHead className="w-[120px]">{t('projectsDeploysColStatus')}</TableHead>
                  <TableHead className="w-[100px]">
                    <span className="inline-flex items-center gap-1">
                      <Timer className="h-3 w-3" />
                      {t('projectsDeploysColDuration')}
                    </span>
                  </TableHead>
                  <TableHead className="w-[100px]">{t('projectsDeploysColTrigger')}</TableHead>
                </TableRow>
              </TableHeader>

              <TableBody>
                {isLoading && <SkeletonRows />}

                {deploys.map((deploy) => (
                  <TableRow
                    key={deploy.id}
                    className="cursor-pointer border-border/40 transition-colors hover:bg-muted/40"
                    onClick={() => navigate(`/projects/${id}/deploys/${deploy.id}`)}
                  >
                    <TableCell className="text-muted-foreground text-xs">
                      {formatRelativeTime(deploy.startedAt ?? deploy.createdAt)}
                    </TableCell>

                    <TableCell>
                      <code className="inline-flex items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                        <GitCommit className="h-3 w-3 shrink-0 opacity-50" />
                        {shortSha(deploy.commitSha)}
                      </code>
                    </TableCell>

                    <TableCell className="max-w-[300px]">
                      <span className="text-sm text-foreground/90">
                        {deploy.commitMsg ? truncate(deploy.commitMsg, 50) : '—'}
                      </span>
                    </TableCell>

                    <TableCell>
                      <StatusBadge status={deploy.status} />
                    </TableCell>

                    <TableCell className="font-mono text-xs text-muted-foreground tabular-nums">
                      {deploy.durationMs != null ? formatDuration(deploy.durationMs) : '—'}
                    </TableCell>

                    <TableCell>
                      <Badge
                        variant={deploy.triggeredBy === 'rollback' ? 'secondary' : 'outline'}
                        className="text-xs font-normal"
                      >
                        {TRIGGER_LABELS[deploy.triggeredBy] ?? deploy.triggeredBy}
                      </Badge>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>

          <div className="space-y-2 md:hidden">
            {isLoading &&
              Array.from({ length: 6 }).map((_, i) => (
                <Card key={i} className="space-y-2 p-3">
                  <Skeleton className="h-4 w-24" />
                  <Skeleton className="h-4 w-48" />
                </Card>
              ))}

            {deploys.map((deploy) => (
              <Card
                key={deploy.id}
                className="cursor-pointer p-3 transition-colors hover:bg-muted/50"
                onClick={() => navigate(`/projects/${id}/deploys/${deploy.id}`)}
              >
                <div className="flex items-center justify-between gap-2">
                  <code className="inline-flex items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                    <GitCommit className="h-3 w-3 shrink-0 opacity-50" />
                    {shortSha(deploy.commitSha)}
                  </code>
                  <StatusBadge status={deploy.status} />
                </div>
                <p className="mt-1.5 text-sm text-foreground/90">
                  {deploy.commitMsg ? truncate(deploy.commitMsg, 50) : '—'}
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-2 text-micro text-muted-foreground">
                  <span>{formatRelativeTime(deploy.startedAt ?? deploy.createdAt)}</span>
                  <span className="font-mono tabular-nums">
                    {deploy.durationMs != null ? formatDuration(deploy.durationMs) : '—'}
                  </span>
                  <Badge
                    variant={deploy.triggeredBy === 'rollback' ? 'secondary' : 'outline'}
                    className="text-micro font-normal"
                  >
                    {TRIGGER_LABELS[deploy.triggeredBy] ?? deploy.triggeredBy}
                  </Badge>
                </div>
              </Card>
            ))}
          </div>
        </>
      )}

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-xs text-muted-foreground tabular-nums">
            {ru.projectsDeploysPage(page, totalPages)}
          </p>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              <ChevronLeft className="h-4 w-4" />
              {t('projectsDeploysPrev')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              {t('projectsDeploysNext')}
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
