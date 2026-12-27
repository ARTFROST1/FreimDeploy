import { useState } from 'react';
import { Link } from 'react-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { mutationErrorText } from '@/lib/mutation-error';
import {
  Server as ServerIcon,
  Plus,
  Loader2,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  Laptop,
  Archive,
} from 'lucide-react';
import { toast } from 'sonner';

import {
  fetchServers,
  createServer,
  checkServer,
  type ServerWithCount,
  type CreatedServer,
  type ServerCheckResult,
} from '@/api/servers';
import { fetchActiveBackupJobs, fetchServerBackupStatus } from '@/api/backups';
import { activeJobsPollMs } from '@/lib/backup-progress';
import {
  BACKUP_TONE_STYLE,
  formatBackupAge,
  serverBackupTone,
  serverBackupWorstAge,
} from '@/lib/backup-status';

import {
  Button,
  Input,
  Label,
  Card,
  CardHeader,
  CardContent,
  CardTitle,
  CardDescription,
  Badge,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Skeleton,
} from '@fd/uikit';
import { HelpNote } from '@/components/help-note';
import { ru, t } from '@/i18n';
import { ServerStatusBadge, CopyField } from '@/components/server-helpers';

// ---------------------------------------------------------------------------
// Add server dialog: form → created (bootstrap instructions)
// ---------------------------------------------------------------------------

function AddServerDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [host, setHost] = useState('');
  const [sshPort, setSshPort] = useState('22');
  const [created, setCreated] = useState<CreatedServer | null>(null);

  const mutation = useMutation({
    mutationFn: createServer,
    onSuccess: (server) => {
      queryClient.invalidateQueries({ queryKey: ['servers'] });
      setCreated(server);
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformServersAddFailed'))),
  });

  const reset = () => {
    setName('');
    setHost('');
    setSshPort('22');
    setCreated(null);
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && reset()}>
      <DialogContent className="max-w-lg">
        {!created ? (
          <>
            <DialogHeader>
              <DialogTitle>{t('platformServersAddTitle')}</DialogTitle>
              <DialogDescription>{t('platformServersAddDescription')}</DialogDescription>
            </DialogHeader>
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                mutation.mutate({
                  name,
                  host,
                  sshPort: Number(sshPort) || 22,
                  sshUser: 'frostdeploy',
                  portRangeStart: 4300,
                  portRangeEnd: 4999,
                });
              }}
            >
              <div className="space-y-2">
                <Label htmlFor="srv-name">{t('platformServersFieldName')}</Label>
                <Input
                  id="srv-name"
                  placeholder={t('platformServersFieldNamePlaceholder')}
                  value={name}
                  onChange={(e) => setName(e.target.value.toLowerCase())}
                  pattern="[a-z0-9][a-z0-9-]*"
                  required
                />
                <p className="text-xs text-muted-foreground">{t('platformServersFieldNameHint')}</p>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2 space-y-2">
                  <Label htmlFor="srv-host">{t('platformServersFieldHost')}</Label>
                  <Input
                    id="srv-host"
                    placeholder={t('platformServersFieldHostPlaceholder')}
                    value={host}
                    onChange={(e) => setHost(e.target.value.trim())}
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="srv-port">{t('platformServersFieldSshPort')}</Label>
                  <Input
                    id="srv-port"
                    value={sshPort}
                    onChange={(e) => setSshPort(e.target.value)}
                    inputMode="numeric"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <Button type="button" variant="outline" onClick={reset}>
                  {t('commonCancel')}
                </Button>
                <Button type="submit" disabled={mutation.isPending}>
                  {mutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {t('platformServersCreate')}
                </Button>
              </div>
            </form>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{ru.platformServersCreatedTitle(created.name)}</DialogTitle>
              <DialogDescription>{t('platformServersCreatedDescription')}</DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <CopyField label={t('platformServersBootstrapLabel')} value={created.bootstrapCmd} />
              <CopyField label={t('platformServersPublicKeyLabel')} value={created.publicKey} />
            </div>
            <div className="flex justify-end pt-2">
              <Button onClick={reset}>{t('platformServersDone')}</Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Backups on a server card (stage 7, task 3 —
// docs/superpowers/plans/2026-08-16-backups-stage7-ui.md)
// ---------------------------------------------------------------------------

function BackupSection({ server }: { server: ServerWithCount }) {
  const { data: status } = useQuery({
    queryKey: ['backup-status', server.id],
    queryFn: () => fetchServerBackupStatus(server.id),
  });
  // Один общий кэш с карточкой «Сейчас выполняется» на /backups: фильтр по
  // серверу — на клиенте, чтобы N карточек серверов не поллили N запросов.
  const { data: activeJobs } = useQuery({
    queryKey: ['backup-active-jobs'],
    queryFn: () => fetchActiveBackupJobs(),
    refetchInterval: (query) => activeJobsPollMs(query.state.data),
  });
  const serverJobs = activeJobs?.filter((j) => j.serverId === server.id) ?? [];

  if (!status) return null;

  const tone = serverBackupTone(status);
  const age = serverBackupWorstAge(status);
  const label = !status.configured
    ? t('platformServersBackupNotConfigured')
    : tone === 'bad' || age === null
      ? t('platformServersBackupNoneOk')
      : ru.platformServersBackupLast(formatBackupAge(age));

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <Archive className="h-3.5 w-3.5 text-muted-foreground" />
      <span className="text-muted-foreground">{t('platformServersBackupLabel')}</span>
      <Badge variant="outline" className={`border-0 font-normal ${BACKUP_TONE_STYLE[tone]}`}>
        {label}
      </Badge>
      {serverJobs.length > 0 && (
        <span className="flex items-center gap-1 text-muted-foreground">
          <Loader2 className="h-3 w-3 animate-spin" />
          {serverJobs.some((j) => j.status === 'running')
            ? t('platformServersBackupRunning')
            : t('platformServersBackupInQueue')}
        </span>
      )}
      <Link to="/settings/backups" className="text-xs underline underline-offset-2">
        {t('platformServerOverviewBackupLink')}
      </Link>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Server card
// ---------------------------------------------------------------------------

function ServerCard({ server }: { server: ServerWithCount }) {
  const queryClient = useQueryClient();
  const [lastCheck, setLastCheck] = useState<ServerCheckResult | null>(null);

  const checkMutation = useMutation({
    mutationFn: () => checkServer(server.id),
    onSuccess: (result) => {
      setLastCheck(result);
      queryClient.invalidateQueries({ queryKey: ['servers'] });
      if (!result.reachable) toast.error(ru.platformServersCheckUnreachable(server.name));
      else if (!result.ready)
        toast.warning(ru.platformServersCheckMissing(server.name, result.missing?.join(', ')));
      else toast.success(ru.platformServersCheckOnline(server.name));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformServersCheckFailed'))),
  });

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            {server.isLocal ? (
              <Laptop className="h-[18px] w-[18px] text-muted-foreground" />
            ) : (
              <ServerIcon className="h-[18px] w-[18px] text-muted-foreground" />
            )}
            <div>
              <CardTitle className="text-base">
                <Link to={`/servers/${server.id}`} className="hover:underline">
                  {server.name}
                </Link>
              </CardTitle>
              <CardDescription className="font-mono text-xs">
                {server.sshUser}@{server.host}
                {server.sshPort !== 22 ? `:${server.sshPort}` : ''}
              </CardDescription>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {!server.isLocal && !server.sshHostFingerprint && (
              <Badge
                variant="outline"
                className="border-0 bg-status-warning/10 font-normal text-status-warning"
              >
                {t('platformServerHostKeyUnverifiedBadge')}
              </Badge>
            )}
            {!server.isLocal && (
              <Badge
                variant="outline"
                className={`border-0 font-normal ${
                  server.profile === 'guest'
                    ? // Информационный бейдж, общая идиома панели — см.
                      // `PredeployBadge` в `ui/src/pages/backups.tsx`.
                      'bg-sky-500/15 text-sky-700 dark:text-sky-400'
                    : 'bg-muted text-muted-foreground'
                }`}
                title={
                  server.profile === 'guest'
                    ? t('platformServersProfileGuestHint')
                    : t('platformServersProfileOwnerHint')
                }
              >
                {server.profile}
                {server.detectedPanel ? ` · ${server.detectedPanel}` : ''}
              </Badge>
            )}
            <ServerStatusBadge status={server.status} />
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
          <span>
            {t('platformServersProjectsLabel')}{' '}
            <span className="text-foreground">{server.projectCount}</span>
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
        </div>

        <BackupSection server={server} />
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------

export default function ServersPage() {
  const [addOpen, setAddOpen] = useState(false);
  const { data: servers, isLoading } = useQuery({
    queryKey: ['servers'],
    queryFn: fetchServers,
    refetchInterval: 60_000,
  });

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6 p-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold">{t('platformServersTitle')}</h1>
          <p className="text-sm text-muted-foreground">{t('platformServersIntro')}</p>
        </div>
        <Button onClick={() => setAddOpen(true)}>
          <Plus className="mr-1.5 h-4 w-4" />
          {t('platformServersAdd')}
        </Button>
      </div>

      {/* Подсказка сплетена с разметкой: жирным выделены ИМЕНА КНОПОК этой же
          страницы, а `<code>` держит команды, которые набирают в терминале. В
          словарь уезжают текстовые куски, команды остаются здесь — перевести
          `ssh root@IP` значило бы дать нерабочую инструкцию. */}
      <HelpNote title={t('platformServersHelpTitle')}>
        <ol>
          <li>{t('platformServersHelpBuyVps')}</li>
          <li>
            {t('platformServersHelpPressAdd')} <strong>{t('platformServersAdd')}</strong>{' '}
            {t('platformServersHelpAddResult')}
          </li>
          <li>
            <strong>{t('platformServersHelpScanLead')}</strong> {t('platformServersHelpScanPress')}{' '}
            <strong>{t('platformServersScan')}</strong> {t('platformServersHelpScanResult')}
          </li>
          <li>
            <strong>{t('platformServersHelpFreshLead')}</strong>{' '}
            {t('platformServersHelpFreshLogin')}
            <code>ssh root@IP</code>
            {t('platformServersHelpFreshRun')} <code>--dry-run</code>
            {t('platformServersHelpFreshTail')}
          </li>
          <li>
            {t('platformServersHelpBackHere')} <strong>{t('platformServersCheck')}</strong>
            {t('platformServersHelpStatusBecomes')}{' '}
            <strong>{t('platformServersStatusOnline')}</strong> {t('platformServersHelpReadyTail')}
          </li>
        </ol>
      </HelpNote>

      {isLoading ? (
        <div className="space-y-3">
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      ) : servers?.length ? (
        <div className="space-y-3">
          {servers.map((s) => (
            <ServerCard key={s.id} server={s} />
          ))}
        </div>
      ) : (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
            <ServerIcon className="h-8 w-8 text-muted-foreground/50" />
            <p className="text-sm text-muted-foreground">{t('platformServersEmpty')}</p>
            <Button variant="outline" onClick={() => setAddOpen(true)}>
              <Plus className="mr-1.5 h-4 w-4" />
              {t('platformServersAddFirst')}
            </Button>
          </CardContent>
        </Card>
      )}

      <AddServerDialog open={addOpen} onClose={() => setAddOpen(false)} />
    </div>
  );
}
