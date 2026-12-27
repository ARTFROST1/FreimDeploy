import { useState } from 'react';
import { Link } from 'react-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Loader2, RefreshCw, Radar, CheckCircle2, AlertCircle, Archive } from 'lucide-react';
import { toast } from 'sonner';
import type { ServerScan } from '@fd/shared';

import { checkServer, scanServer, type ServerCheckResult, type ServerDetails } from '@/api/servers';
import { fetchServerBackupStatus } from '@/api/backups';
import {
  BACKUP_TONE_STYLE,
  formatBackupAge,
  serverBackupTone,
  serverBackupWorstAge,
} from '@/lib/backup-status';
import { mutationErrorText } from '@/lib/mutation-error';
import { useServerContext, ServerLoadError } from '@/components/server-layout';
import { CopyField, parseStoredScan } from '@/components/server-helpers';
import { ScanReport } from '@/components/scan-report';
import { SiteFavicon } from '@/components/site-favicon';
import {
  Button,
  Badge,
  Card,
  CardHeader,
  CardContent,
  CardTitle,
  CardDescription,
  Skeleton,
} from '@fd/uikit';
import { ru, t } from '@/i18n';

/** Здоровье бэкапа этого сервера — только ПОКАЗ; действия — на /settings/backups. */
function BackupHealth({ serverId }: { serverId: string }) {
  const { data: status } = useQuery({
    queryKey: ['backup-status', serverId],
    queryFn: () => fetchServerBackupStatus(serverId),
  });
  if (!status) return null;
  const tone = serverBackupTone(status);
  const age = serverBackupWorstAge(status);
  const label = !status.configured
    ? t('platformServersBackupNotConfigured')
    : tone === 'bad' || age === null
      ? t('platformServersBackupNoneOk')
      : ru.platformServersBackupLast(formatBackupAge(age));
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Archive className="size-4" />
          {t('platformServerOverviewBackupTitle')}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-wrap items-center gap-3 text-sm">
        <Badge variant="outline" className={`border-0 font-normal ${BACKUP_TONE_STYLE[tone]}`}>
          {label}
        </Badge>
        <Link to="/settings/backups" className="text-xs underline underline-offset-2">
          {t('platformServerOverviewBackupLink')}
        </Link>
      </CardContent>
    </Card>
  );
}

export default function ServerOverviewPage() {
  const { id, server, isLoading, isError, error } = useServerContext();

  if (isError) return <ServerLoadError error={error} />;
  if (isLoading || !server) return <Skeleton className="h-48 w-full" />;
  // `key={id}` размонтирует и создаёт тело заново при переходе на другой сервер:
  // без него `useServerContext()` на миг отдаёт `server=undefined` при смене
  // :id (тот же инстанс страницы), а TanStack Query успевает обновить замыкания
  // `onSuccess`/`onError` уже выполняющейся мутации на этот пустой рендер — гонка,
  // из-за которой `server.name` внутри колбэка мог обратиться к `undefined`.
  // Обязательный проп `server: ServerDetails` в теле убирает саму возможность
  // такого состояния: пока тело смонтировано, сервер гарантированно есть.
  return <ServerOverviewBody key={id} id={id} server={server} />;
}

function ServerOverviewBody({ id, server }: { id: string; server: ServerDetails }) {
  const queryClient = useQueryClient();
  const [lastCheck, setLastCheck] = useState<ServerCheckResult | null>(null);
  const [scan, setScan] = useState<ServerScan | null>(null);

  // Мутации check/scan — дословно из бывшей ServerCard (servers.tsx), с
  // инвалидацией и списка, и этой страницы.
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['servers'] });
    queryClient.invalidateQueries({ queryKey: ['server', id] });
  };

  const scanMutation = useMutation({
    mutationFn: () => scanServer(id),
    onSuccess: (result) => {
      if ('reachable' in result && result.reachable === false) {
        toast.error(ru.platformServersScanUnreachable(server.name, result.error));
        return;
      }
      setScan(result as ServerScan);
      invalidate();
      const rec = (result as ServerScan).recommendation;
      if (rec.ownerBlocked) toast.warning(ru.platformServersScanForeignProd(server.name));
      else toast.success(ru.platformServersScanFree(server.name));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformServersScanFailed'))),
  });

  const checkMutation = useMutation({
    mutationFn: () => checkServer(id),
    onSuccess: (result) => {
      setLastCheck(result);
      invalidate();
      if (!result.reachable) toast.error(ru.platformServersCheckUnreachable(server.name));
      else if (!result.ready)
        toast.warning(ru.platformServersCheckMissing(server.name, result.missing?.join(', ')));
      else toast.success(ru.platformServersCheckOnline(server.name));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformServersCheckFailed'))),
  });

  const storedScan = scan ?? parseStoredScan(server.lastScan);

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('platformServerOverviewFactsTitle')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {/* Факты — дословно из ServerCard: порты, IP, домен (без кнопки
              «изменить» — она на вкладке «Домены»), lastSeenAt */}
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
            {!server.isLocal && (
              <Badge
                variant="outline"
                className={`border-0 font-normal ${
                  server.sshHostFingerprint
                    ? 'bg-status-success/10 text-status-success'
                    : 'bg-status-warning/10 text-status-warning'
                }`}
              >
                {server.sshHostFingerprint
                  ? t('platformServerHostKeyVerified')
                  : t('platformServerHostKeyUnverifiedBadge')}
              </Badge>
            )}
            <span>
              {t('platformServersProjectsLabel')}{' '}
              <span className="text-foreground">{server.projects.length}</span>
            </span>
            <span>{ru.platformServersPortsRange(server.portRangeStart, server.portRangeEnd)}</span>
            {server.publicIp && <span>{ru.platformServersIp(server.publicIp)}</span>}
            <span>
              {t('platformServersDomainLabel')}{' '}
              {server.platformDomain ? (
                <span className="text-foreground">{server.platformDomain}</span>
              ) : (
                <span>{t('platformServersDomainUnset')}</span>
              )}
            </span>
            {server.lastSeenAt && (
              <span>
                {ru.platformServersCheckedAt(new Date(server.lastSeenAt).toLocaleString('ru-RU'))}
              </span>
            )}
          </div>

          {/* Плашки lastCheck — дословно */}
          {lastCheck && lastCheck.reachable && !lastCheck.ready && (
            <div className="flex items-start gap-2 rounded-md bg-status-warning/10 px-3 py-2 text-xs text-status-warning">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{ru.platformServersMissingNote(lastCheck.missing?.join(', '))}</span>
            </div>
          )}
          {lastCheck?.ready && (
            <div className="flex items-center gap-2 rounded-md bg-status-success/10 px-3 py-2 text-xs text-status-success">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span>{ru.platformServersReadyNote(lastCheck.facts?.node)}</span>
            </div>
          )}

          {/* Кнопки check / scan — дословно; caddy-apply и delete здесь НЕТ */}
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => checkMutation.mutate()}
              disabled={checkMutation.isPending}
            >
              {checkMutation.isPending ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
              )}
              {t('platformServersCheck')}
            </Button>
            {!server.isLocal && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => scanMutation.mutate()}
                disabled={scanMutation.isPending}
              >
                {scanMutation.isPending ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Radar className="mr-1.5 h-3.5 w-3.5" />
                )}
                {t('platformServersScan')}
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {storedScan && <ScanReport serverId={id} scan={storedScan} currentProfile={server.profile} />}

      <BackupHealth serverId={id} />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('platformServerOverviewProjectsTitle')}</CardTitle>
        </CardHeader>
        <CardContent>
          {server.projects.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t('platformServerOverviewProjectsEmpty')}
            </p>
          ) : (
            <ul className="divide-y divide-border/60">
              {server.projects.map((p) => (
                <li key={p.id}>
                  <Link
                    to={`/projects/${p.id}`}
                    className="flex items-center gap-2 py-2 text-sm hover:underline"
                  >
                    <SiteFavicon name={p.name} projectId={p.id} size={16} />
                    {p.name}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('platformServerOverviewKeyTitle')}</CardTitle>
          <CardDescription>{t('platformServerOverviewKeyHint')}</CardDescription>
        </CardHeader>
        <CardContent>
          {server.publicKey ? (
            <CopyField label={t('platformServerOverviewKeyTitle')} value={server.publicKey} />
          ) : (
            <p className="text-sm text-muted-foreground">{t('platformServerOverviewKeyMissing')}</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
