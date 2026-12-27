/**
 * Страница бэкапов — две вкладки: «Состояние» (как дела) и «Настройка» (как
 * устроено).
 *
 * До перестройки это была одна колонка из семи карточек, где журналы и формы
 * чередовались, три разные сущности назывались словом «Бэкапы», а главный
 * вопрос — «всё ли в порядке» — отвечался пятой карточкой вниз, внутри блока
 * про настройку алертов. Состояния по серверам и слоям на странице не было
 * вовсе: оно жило на /servers, схлопнутое в один бэйдж по худшему слою.
 *
 * Разделение по вопросу, а не по подсистеме: «Состояние» открыто по
 * умолчанию, потому что за ним приходят каждый раз, а в «Настройку» —
 * раз в год. Внутренние правила (тона, пороги, маски секретов, dry-run
 * перед восстановлением) не менялись ни одним символом.
 */
import { useState, useEffect, useRef, Fragment, type ReactNode } from 'react';
import { useQuery, useQueries, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import {
  Loader2,
  Download,
  Upload,
  AlertCircle,
  ShieldAlert,
  ShieldCheck,
  Archive,
  Scissors,
  Clock,
  CircleCheck,
  HardDrive,
  History,
  KeyRound,
  Bell,
  Server as ServerIcon,
  MoreHorizontal,
  RotateCcw,
  Settings2,
  Timer,
} from 'lucide-react';
import { toast } from 'sonner';
import { useCurrentUser } from '@/hooks/use-current-user';
import { can } from '@/lib/permissions';
import { copyWithToast } from '@/components/copy-to-clipboard';
import { mutationErrorText } from '@/lib/mutation-error';
import { BackupProvisionDialog } from '@/components/backup-provision-dialog';

import type { BackupInstanceStatus, BackupServerStatus, Server } from '@fd/shared';
import {
  fetchBackupConfig,
  saveBackupConfig,
  testBackupConnection,
  fetchBackups,
  createBackup,
  restoreBackup,
  fetchBackupRuns,
  fetchBackupPolicy,
  pruneServerBackups,
  fetchRestoreStatus,
  dismissRestoreFailure,
  fetchHealthSummary,
  fetchAlertsConfig,
  saveAlertsConfig,
  testAlertChannels,
  generateHealthToken,
  fetchServerSnapshots,
  fetchServerBackupStatus,
  runServerBackup,
  restoreDryRun,
  startRestore,
  fetchBucketChecks,
  fetchRestoreRuns,
  fetchActiveBackupJobs,
  fetchBackupJob,
  fetchOwnerKey,
  saveOwnerKey,
  sealAllPasswords,
  revealBackupSecrets,
  type BackupObject,
} from '@/api/backups';
import { fetchServers } from '@/api/servers';
import { fetchProjects } from '@/api/projects';
import { fetchIpWhitelist } from '@/api/settings';
import {
  BACKUP_TONE_STATUS,
  BACKUP_TONE_STYLE,
  formatBackupAge,
  formatBytes,
  instanceTone,
  layerName,
  describeBackupAlert,
  type BackupTone,
} from '@/lib/backup-status';
import {
  summarizeFreshness,
  summarizeProtection,
  summarizeRunWindow,
  worstBackupTone,
} from '@/lib/backup-summary';
import {
  activeJobsPollMs,
  describeActiveJob,
  describeJobOutcome,
  describeJobState,
  finishedJobIds,
  restoreStageDots,
} from '@/lib/backup-progress';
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
  Skeleton,
  Alert,
  AlertDescription,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@fd/uikit';
import { StatusIcon } from '@/components/status-icon';
import { MetricCard } from '@/components/metric-card';
import { HelpNote } from '@/components/help-note';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { cn } from '@/lib/utils';
import { restoreSnapshotChoices, restoreSnapshotLabel } from '@/lib/restore-snapshots';
import { ru, t } from '@/i18n';

const MASK = '••••••••';

/** Окно сводки. Подпись тайлов и спарклайн обязаны говорить об одном сроке. */
const SUMMARY_DAYS = 7;
/** Столько прогонов страница просит у API — и столько же учитывает сводка. */
const RUNS_LIMIT = 50;

/**
 * Пилюля состояния по формуле статус-бэйджа (спека редизайна §1.5): значок
 * GitHub-идиомы + текст, фон — тот же цвет 12%. Своей `StatusBadge` тут мало:
 * у бэкапов свои подписи («4 ч назад», «ни разу»), а не словарь статусов
 * деплоя.
 */
function TonePill({
  tone,
  children,
  className,
}: {
  tone: BackupTone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium',
        BACKUP_TONE_STYLE[tone],
        className,
      )}
    >
      <StatusIcon status={BACKUP_TONE_STATUS[tone]} />
      {children}
    </span>
  );
}

/** Строка «слой» одним словарём на всю страницу: «панель» / «сайты». */
function LayerTag({ instance }: { instance: string }) {
  return <span className="text-xs text-muted-foreground">{layerName(instance)}</span>;
}

/**
 * Информационный бейдж — одна идиома на всю панель (та же в `servers.tsx`,
 * `project-overview.tsx` и `security.tsx`): «просто сведение», не успех и не
 * ошибка. Палитра здесь сознательная: нейтрально-информационного токена в
 * `packages/ui/src/styles/tokens.css` нет, `--link` закреплён за ссылками, а
 * `--status-*` — за состояниями. Тон светлой темы `sky-700`, а не `sky-600`:
 * подпись мелкая (`text-xs`), и 4.36:1 у 600-го не дотягивал до 4.5:1.
 */
function PredeployBadge() {
  return (
    <Badge
      variant="outline"
      className="border-0 bg-sky-500/15 text-xs font-normal whitespace-nowrap text-sky-700 dark:text-sky-400"
    >
      {t('platformBackupsPredeploy')}
    </Badge>
  );
}

function SkeletonRows({ rows = 4, cols }: { rows?: number; cols: number }) {
  return (
    <>
      {Array.from({ length: rows }).map((_, i) => (
        <TableRow key={i} className="hover:bg-transparent">
          {Array.from({ length: cols }).map((__, j) => (
            <TableCell key={j}>
              <Skeleton className="h-4 w-full" />
            </TableCell>
          ))}
        </TableRow>
      ))}
    </>
  );
}

function EmptyRow({
  colSpan,
  icon: Icon,
  title,
  hint,
}: {
  colSpan: number;
  icon: typeof Archive;
  title: string;
  hint?: ReactNode;
}) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell colSpan={colSpan} className="h-40 text-center">
        <div className="flex flex-col items-center gap-3 text-muted-foreground">
          <Icon className="h-10 w-10 opacity-20" />
          <div>
            <p className="font-medium">{title}</p>
            {hint && <p className="text-xs">{hint}</p>}
          </div>
        </div>
      </TableCell>
    </TableRow>
  );
}

/**
 * Статусы бэкапа по всем серверам одним хуком. Ключи запросов те же, что на
 * странице серверов (`['backup-status', id]`), поэтому кэш общий и переход
 * между страницами не дёргает API заново.
 */
function useServerStatuses(servers: Server[] | undefined) {
  const results = useQueries({
    queries: (servers ?? []).map((s) => ({
      queryKey: ['backup-status', s.id],
      queryFn: () => fetchServerBackupStatus(s.id),
    })),
  });
  return {
    statuses: results.map((r) => r.data),
    isLoading: results.some((r) => r.isLoading),
  };
}

// ---------------------------------------------------------------------------
// Restore-failure banner (stage 7, task 4 — the read side of
// server/src/lib/restore-report.ts; ROADMAP §6.5's "last_restore_failure
// пишется, но нигде не показывается")
// ---------------------------------------------------------------------------

function RestoreFailureBanner({ canManage }: { canManage: boolean }) {
  const queryClient = useQueryClient();
  const { data } = useQuery({ queryKey: ['restore-status'], queryFn: fetchRestoreStatus });

  const dismiss = useMutation({
    mutationFn: dismissRestoreFailure,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['restore-status'] }),
    onError: (err) => toast.error(mutationErrorText(err, t('platformBackupsDismissFailed'))),
  });

  if (!data?.lastFailure) return null;
  const f = data.lastFailure;

  return (
    <Alert variant="destructive" className="flex items-start justify-between gap-3">
      <AlertCircle className="h-4 w-4" />
      <AlertDescription className="flex-1">
        {ru.platformBackupsRestoreFailedAt(new Date(f.at).toLocaleString('ru-RU'))}{' '}
        <strong>{t('platformBackupsRestoreRolledBack')}</strong>
        {ru.platformBackupsRestoreFailedReason(f.reason)}{' '}
        <code className="font-mono text-xs">{f.key}</code>
        {t('platformBackupsRestoreFailedDetails')}{' '}
        <code className="font-mono text-xs">docs/runbooks/07-restore.md</code>.
      </AlertDescription>
      {/* `POST /restore/status/dismiss` закрыт `manage_servers` — инвариант 8:
          скрытая кнопка = отвергнутый запрос. Само предупреждение оператору
          показываем: читать состояние ему разрешено (`view`). */}
      {canManage && (
        <Button
          variant="outline"
          size="sm"
          className="shrink-0"
          onClick={() => dismiss.mutate()}
          disabled={dismiss.isPending}
        >
          {t('platformBackupsDismiss')}
        </Button>
      )}
    </Alert>
  );
}

// ---------------------------------------------------------------------------
// Сводка: четыре тайла и вердикт здоровья
// ---------------------------------------------------------------------------

function SummaryTiles({
  statuses,
  isLoading,
}: {
  statuses: (BackupServerStatus | undefined)[];
  isLoading: boolean;
}) {
  // Тот же ключ, что у истории с фильтром «все серверы»: когда фильтр не
  // тронут (а это состояние по умолчанию), запрос ровно один на двоих.
  const { data: runs } = useQuery({
    queryKey: ['backup-runs', 'all'],
    queryFn: () => fetchBackupRuns({ limit: RUNS_LIMIT }),
  });

  if (isLoading) {
    return (
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-[92px] rounded-lg" />
        ))}
      </div>
    );
  }

  const protection = summarizeProtection(statuses);
  const freshness = summarizeFreshness(statuses);
  const tone = worstBackupTone(statuses);
  const window = summarizeRunWindow(runs, { days: SUMMARY_DAYS, limit: RUNS_LIMIT });

  const protectionTone: BackupTone =
    protection.total === 0
      ? 'none'
      : protection.configured === protection.total
        ? 'ok'
        : protection.configured === 0
          ? 'bad'
          : 'warn';

  const freshnessLabel = freshness.neverSucceeded
    ? t('platformBackupsNever')
    : freshness.ageSeconds === null
      ? '—'
      : formatBackupAge(freshness.ageSeconds);

  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <MetricCard
        icon={ShieldCheck}
        label={t('platformBackupsTileProtected')}
        value={
          <TonePill tone={protectionTone} className="px-2.5 py-1 text-sm">
            {ru.platformBackupsOfTotal(protection.configured, protection.total)}
          </TonePill>
        }
        hint={
          protection.total === 0
            ? t('platformBackupsNoServersYet')
            : t('platformBackupsServersWithAgent')
        }
      />
      <MetricCard
        icon={Clock}
        label={t('platformBackupsTileFreshness')}
        value={
          <TonePill tone={tone} className="px-2.5 py-1 text-sm">
            {freshnessLabel}
          </TonePill>
        }
        hint={
          freshness.layers === 0
            ? t('platformBackupsNothingToMeasure')
            : ru.platformBackupsWorstOfLayers(freshness.layers)
        }
      />
      <MetricCard
        icon={CircleCheck}
        label={t('platformBackupsTileSuccess')}
        value={window.successRate === null ? '—' : `${Math.round(window.successRate * 100)}%`}
        hint={
          window.total === 0
            ? ru.platformBackupsWindowEmpty(SUMMARY_DAYS)
            : ru.platformBackupsWindowSummary(
                window.ok,
                window.total,
                SUMMARY_DAYS,
                window.truncated,
              )
        }
        sparkline={window.daily.map((d) => d.count)}
      />
      <MetricCard
        icon={HardDrive}
        label={t('platformBackupsTileGrowth')}
        value={formatBytes(window.bytesAdded)}
        hint={ru.platformBackupsOverDays(SUMMARY_DAYS)}
        sparkline={window.daily.map((d) => d.bytes)}
      />
    </div>
  );
}

/**
 * Тревоги здоровья. Зелёной плашки «всё здорово» здесь больше нет: на это
 * отвечают тайлы выше, а вечнозелёный баннер только приучал не читать
 * цветные блоки на этой странице.
 */
function HealthAlerts() {
  const { data: health } = useQuery({ queryKey: ['backup-health'], queryFn: fetchHealthSummary });
  if (!health || health.ok) return null;

  return (
    <Alert variant="destructive">
      <AlertCircle className="h-4 w-4" />
      <AlertDescription>
        <ul className="space-y-1">
          {health.alerts.map((alert, i) => (
            <li key={i}>{describeBackupAlert(alert)}</li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}

// ---------------------------------------------------------------------------
// Активные джобы бэкапа/восстановления (ROADMAP §6.17 п.16 — запрос владельца
// после BKP-16: между «поставлено в очередь» и строкой в истории панель не
// показывала ничего; о провале restore владелец узнавал из journalctl).
// Поллит GET /api/backups/jobs/active; по исчезновению джобы из списка
// забирает её терминальный исход и показывает тост. Вся вычислимая логика —
// в ui/src/lib/backup-progress.ts (конвенция: тесты панели не видят .tsx).
// ---------------------------------------------------------------------------

const STAGE_DOT_STATUS = { done: 'success', active: 'building', pending: 'queued' } as const;
const STAGE_DOT_STYLE = {
  done: 'text-status-success',
  active: 'text-status-building',
  pending: 'text-muted-foreground/50',
} as const;

function ActiveJobsCard() {
  const queryClient = useQueryClient();
  const { data: jobs } = useQuery({
    queryKey: ['backup-active-jobs'],
    queryFn: () => fetchActiveBackupJobs(),
    refetchInterval: (query) => activeJobsPollMs(query.state.data),
  });
  const { data: servers } = useQuery({ queryKey: ['servers'], queryFn: fetchServers });

  // Прошлый список — в ref, не в state: обновление state из эффекта,
  // зависящего от него же, крутило бы эффект вхолостую.
  const seenIds = useRef<string[]>([]);
  useEffect(() => {
    if (!jobs) return;
    const finished = finishedJobIds(seenIds.current, jobs);
    seenIds.current = jobs.map((j) => j.id);
    if (!finished.length) return;
    void Promise.all(finished.map((id) => fetchBackupJob(id).catch(() => null))).then((done) => {
      for (const job of done) {
        const outcome = job && describeJobOutcome(job);
        if (!outcome) continue;
        if (outcome.ok) toast.success(outcome.text);
        else toast.error(outcome.text);
      }
      void queryClient.invalidateQueries({ queryKey: ['backup-runs'] });
      void queryClient.invalidateQueries({ queryKey: ['restore-runs'] });
      void queryClient.invalidateQueries({ queryKey: ['backup-status'] });
    });
  }, [jobs, queryClient]);

  if (!jobs?.length) return null;
  const serverName = (id: string | null) =>
    id ? (servers?.find((s) => s.id === id)?.name ?? id.slice(0, 8)) : null;

  return (
    <Card className="border-status-building/40">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <StatusIcon status="building" className="size-4 text-status-building" />
          {t('platformBackupsRunningNow')}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {jobs.map((job) => (
          <div key={job.id} className="space-y-1.5 text-sm">
            <div className="flex items-center justify-between gap-3">
              <span className="font-medium">
                {describeActiveJob(job, serverName(job.serverId))}
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {describeJobState(job)}
              </span>
            </div>
            {job.type === 'restore' && job.status === 'running' && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                {restoreStageDots(job.stage).map((dot) => (
                  <span
                    key={dot.key}
                    className={cn('flex items-center gap-1 text-xs', STAGE_DOT_STYLE[dot.state])}
                  >
                    <StatusIcon status={STAGE_DOT_STATUS[dot.state]} />
                    <span className={dot.state === 'pending' ? '' : 'text-foreground'}>
                      {dot.label}
                    </span>
                  </span>
                ))}
              </div>
            )}
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Матрица «сервер × слой» — то, чего на странице не было вовсе.
//
// Репозиторий один на сервер, но серий бэкапа две, и здоровье у них
// независимое (BKP-F2: слой sites мёртв месяцами, живой platform держит
// вердикт зелёным). Бэйдж на /servers схлопывает слои в худший — здесь они
// разведены по колонкам, и действия сервера живут в его же строке, а не за
// выпадашкой-фильтром, как раньше.
// ---------------------------------------------------------------------------

function LayerCell({ inst }: { inst: BackupInstanceStatus | undefined }) {
  if (!inst) return <TableCell className="text-xs text-muted-foreground">—</TableCell>;

  const tone = instanceTone(inst);
  const last = inst.lastSuccess;
  // Текст при ok=true — это предупреждение агента (BKP-F25). Раньше его
  // показывал только `title`, то есть на практике никто.
  const note = inst.lastRun?.error ?? null;

  return (
    <TableCell className="align-top">
      <TonePill tone={tone}>{formatBackupAge(inst.ageSeconds)}</TonePill>
      {last && (
        <div className="mt-1 flex items-center gap-1.5 font-mono text-micro text-muted-foreground">
          <span>{formatBytes(last.bytesAdded)}</span>
          {last.snapshotId && <span className="opacity-60">{last.snapshotId.slice(0, 8)}</span>}
        </div>
      )}
      {note && (
        <p className="mt-1 max-w-[22ch] text-micro leading-snug text-status-warning">{note}</p>
      )}
    </TableCell>
  );
}

/**
 * Карточная версия `LayerCell` (волна perf-mobile, задача 7, ниже `md`) —
 * та же логика и подписи, но без обёртки `<td>` и с подписью слоя внутри
 * карточки (в таблице подпись несёт заголовок колонки, здесь его нет).
 */
function LayerBlock({ label, inst }: { label: string; inst: BackupInstanceStatus | undefined }) {
  if (!inst) {
    return (
      <div>
        <p className="text-micro text-muted-foreground">{label}</p>
        <span className="text-xs text-muted-foreground">—</span>
      </div>
    );
  }

  const tone = instanceTone(inst);
  const last = inst.lastSuccess;
  const note = inst.lastRun?.error ?? null;

  return (
    <div>
      <p className="text-micro text-muted-foreground">{label}</p>
      <TonePill tone={tone}>{formatBackupAge(inst.ageSeconds)}</TonePill>
      {last && (
        <div className="mt-1 flex items-center gap-1.5 font-mono text-micro text-muted-foreground">
          <span>{formatBytes(last.bytesAdded)}</span>
          {last.snapshotId && <span className="opacity-60">{last.snapshotId.slice(0, 8)}</span>}
        </div>
      )}
      {note && <p className="mt-1 text-micro leading-snug text-status-warning">{note}</p>}
    </div>
  );
}

function ServerMatrixCard({
  servers,
  statuses,
  isLoading,
  canManage,
}: {
  servers: Server[] | undefined;
  statuses: (BackupServerStatus | undefined)[];
  isLoading: boolean;
  /** `manage_servers` — то же право, что у запуска бэкапа, prune и restore. */
  canManage: boolean;
}) {
  const queryClient = useQueryClient();
  const [restoreFor, setRestoreFor] = useState<Server | null>(null);
  const [pruneFor, setPruneFor] = useState<Server | null>(null);
  const [provisionFor, setProvisionFor] = useState<Server | null>(null);

  const runNow = useMutation({
    mutationFn: (serverId: string) => runServerBackup(serverId),
    onSuccess: ({ coalesced }, serverId) => {
      const name = servers?.find((s) => s.id === serverId)?.name ?? serverId.slice(0, 8);
      toast.success(
        coalesced ? ru.platformServersBackupCoalesced(name) : ru.platformServersBackupQueued(name),
      );
      queryClient.invalidateQueries({ queryKey: ['backup-status', serverId] });
      queryClient.invalidateQueries({ queryKey: ['backup-active-jobs'] });
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformServersBackupRunFailed'))),
  });

  const prune = useMutation({
    mutationFn: (serverId: string) => pruneServerBackups(serverId),
    onSuccess: ({ results }) => {
      // По строке на слой: цифры одного слоя, выданные за «весь репозиторий»,
      // уже приводили к неверным выводам о ретенции (BKP-F12).
      const failed = results.filter((r) => r.refused || !r.ok);
      if (failed.length) {
        for (const r of failed) {
          toast.error(
            ru.platformBackupsPruneFailed(
              layerName(r.instance),
              r.reason ?? r.error ?? t('platformBackupsSeePanelLog'),
            ),
          );
        }
      } else {
        toast.success(
          results
            .map((r) =>
              ru.platformBackupsPruneDone(layerName(r.instance), r.forgottenCount, r.keptCount),
            )
            .join(' · '),
        );
      }
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformBackupsPruneRunFailed'))),
  });

  const rows = servers ?? [];

  return (
    <Card className="overflow-hidden">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Archive className="h-4 w-4 text-muted-foreground" />
          {t('platformBackupsMatrixTitle')}
        </CardTitle>
        <CardDescription>{t('platformBackupsMatrixHint')}</CardDescription>
      </CardHeader>
      {/* Четыре колонки (сервер, слой «панель», слой «сайты», меню действий)
          не влезали в 375px даже с процентными ширинами — живой прогон
          07.09.2026 поймал горизонтальный скролл внутри вертикально
          скроллящейся страницы. Ниже md — те же серверы карточками, таблица
          остаётся прежней для md и выше. */}
      <div className="hidden md:block">
        <Table>
          <TableHeader>
            <TableRow className="border-border/60 hover:bg-transparent">
              <TableHead>{t('platformBackupsColServer')}</TableHead>
              <TableHead className="w-[30%]">{t('platformBackupsColLayerPlatform')}</TableHead>
              <TableHead className="w-[30%]">{t('platformBackupsColLayerSites')}</TableHead>
              <TableHead className="w-[52px]" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading && <SkeletonRows cols={4} rows={2} />}

            {!isLoading && rows.length === 0 && (
              <EmptyRow
                colSpan={4}
                icon={ServerIcon}
                title={t('platformBackupsNoServers')}
                hint={
                  <Link to="/servers" className="underline underline-offset-2">
                    {t('platformBackupsAddServerLink')}
                  </Link>
                }
              />
            )}

            {!isLoading &&
              rows.map((server, i) => {
                const status = statuses[i];
                const configured = status?.configured ?? false;
                const platform = status?.instances.find((x) => x.instance === 'platform');
                const sites = status?.instances.find((x) => x.instance === 'sites');

                return (
                  <TableRow key={server.id} className="border-border/40 hover:bg-muted/40">
                    <TableCell className="align-top">
                      <div className="font-medium">{server.name}</div>
                      <div className="font-mono text-micro text-muted-foreground">
                        {server.host}
                      </div>
                    </TableCell>

                    {configured ? (
                      <>
                        <LayerCell inst={platform} />
                        <LayerCell inst={sites} />
                      </>
                    ) : (
                      <TableCell colSpan={2} className="align-top">
                        <TonePill tone="none">{t('platformBackupsNotConfigured')}</TonePill>
                        {canManage ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="mt-1 px-2"
                            onClick={() => setProvisionFor(server)}
                          >
                            {t('platformServersBackupEnableMore')}
                          </Button>
                        ) : (
                          <p className="mt-1 text-micro text-muted-foreground">
                            {t('platformBackupsEnableNeedsRights')}
                          </p>
                        )}
                      </TableCell>
                    )}

                    <TableCell className="align-top">
                      {/* Всё меню — это мутации за `manage_servers` (инвариант
                          8), «Настроить» в их числе. Оператору его не
                          показываем вовсе: выключенное меню обещает, что его
                          можно включить. Триггер больше не гасится по
                          `!configured` целиком — на ненастроенном сервере в
                          меню один пункт, «Настроить». */}
                      {canManage && (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={ru.platformBackupsServerActionsAria(server.name)}
                            >
                              <MoreHorizontal className="h-4 w-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            {configured && (
                              <DropdownMenuItem
                                onClick={() => runNow.mutate(server.id)}
                                disabled={runNow.isPending}
                              >
                                <Upload className="mr-2 h-3.5 w-3.5" />
                                {t('platformBackupsSnapshotNow')}
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuItem onClick={() => setProvisionFor(server)}>
                              <Settings2 className="mr-2 h-3.5 w-3.5" />
                              {t('platformBackupsConfigureMenu')}
                            </DropdownMenuItem>
                            {configured && (
                              <>
                                <DropdownMenuItem onClick={() => setRestoreFor(server)}>
                                  <Download className="mr-2 h-3.5 w-3.5" />
                                  {t('platformBackupsRestoreData')}
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  onClick={() => setPruneFor(server)}
                                  disabled={prune.isPending}
                                >
                                  <Scissors className="mr-2 h-3.5 w-3.5" />
                                  {t('platformBackupsPruneMenu')}
                                </DropdownMenuItem>
                              </>
                            )}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
          </TableBody>
        </Table>
      </div>

      <div className="space-y-2 p-4 md:hidden">
        {isLoading &&
          Array.from({ length: 2 }).map((_, i) => (
            <Card key={i} className="space-y-2 p-3">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-4 w-full" />
            </Card>
          ))}

        {!isLoading && rows.length === 0 && (
          <Card className="flex flex-col items-center gap-3 py-10 text-center text-muted-foreground">
            <ServerIcon className="h-10 w-10 opacity-20" />
            <div>
              <p className="font-medium">{t('platformBackupsNoServers')}</p>
              <p className="text-xs">
                <Link to="/servers" className="underline underline-offset-2">
                  {t('platformBackupsAddServerLink')}
                </Link>
              </p>
            </div>
          </Card>
        )}

        {!isLoading &&
          rows.map((server, i) => {
            const status = statuses[i];
            const configured = status?.configured ?? false;
            const platform = status?.instances.find((x) => x.instance === 'platform');
            const sites = status?.instances.find((x) => x.instance === 'sites');

            return (
              <Card key={server.id} className="p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium">{server.name}</p>
                    <p className="font-mono text-micro text-muted-foreground">{server.host}</p>
                  </div>
                  {canManage && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="shrink-0"
                          aria-label={ru.platformBackupsServerActionsAria(server.name)}
                        >
                          <MoreHorizontal className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {configured && (
                          <DropdownMenuItem
                            onClick={() => runNow.mutate(server.id)}
                            disabled={runNow.isPending}
                          >
                            <Upload className="mr-2 h-3.5 w-3.5" />
                            {t('platformBackupsSnapshotNow')}
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuItem onClick={() => setProvisionFor(server)}>
                          <Settings2 className="mr-2 h-3.5 w-3.5" />
                          {t('platformBackupsConfigureMenu')}
                        </DropdownMenuItem>
                        {configured && (
                          <>
                            <DropdownMenuItem onClick={() => setRestoreFor(server)}>
                              <Download className="mr-2 h-3.5 w-3.5" />
                              {t('platformBackupsRestoreData')}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onClick={() => setPruneFor(server)}
                              disabled={prune.isPending}
                            >
                              <Scissors className="mr-2 h-3.5 w-3.5" />
                              {t('platformBackupsPruneMenu')}
                            </DropdownMenuItem>
                          </>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </div>

                {configured ? (
                  <div className="mt-3 grid grid-cols-2 gap-3">
                    <LayerBlock label={t('platformBackupsColLayerPlatform')} inst={platform} />
                    <LayerBlock label={t('platformBackupsColLayerSites')} inst={sites} />
                  </div>
                ) : (
                  <div className="mt-3">
                    <TonePill tone="none">{t('platformBackupsNotConfigured')}</TonePill>
                    {canManage ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="mt-1 px-2"
                        onClick={() => setProvisionFor(server)}
                      >
                        {t('platformServersBackupEnableMore')}
                      </Button>
                    ) : (
                      <p className="mt-1 text-micro text-muted-foreground">
                        {t('platformBackupsEnableNeedsRights')}
                      </p>
                    )}
                  </div>
                )}
              </Card>
            );
          })}
      </div>

      {restoreFor && (
        <RestoreDialog
          serverId={restoreFor.id}
          serverName={restoreFor.name}
          open
          onClose={() => setRestoreFor(null)}
        />
      )}

      <ConfirmDialog
        open={pruneFor !== null}
        onOpenChange={(v) => !v && setPruneFor(null)}
        title={ru.platformBackupsPruneTitle(pruneFor?.name ?? '')}
        description={ru.platformBackupsPruneHint('restic forget --prune')}
        confirmText={t('platformBackupsPruneConfirm')}
        requireTyping={false}
        loading={prune.isPending}
        onConfirm={() => {
          if (pruneFor) prune.mutate(pruneFor.id);
          setPruneFor(null);
        }}
      />

      {provisionFor && (
        <BackupProvisionDialog server={provisionFor} open onClose={() => setProvisionFor(null)} />
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Granular restore (stage 7b): pick a snapshot → project → dry-run → confirm
// ---------------------------------------------------------------------------

function RestoreDialog({
  serverId,
  serverName,
  open,
  onClose,
}: {
  serverId: string;
  serverName: string;
  open: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const { data: snapshots } = useQuery({
    queryKey: ['backup-snapshots', serverId],
    queryFn: () => fetchServerSnapshots(serverId),
    enabled: open,
  });
  const { data: servers } = useQuery({ queryKey: ['servers'], queryFn: fetchServers });
  const { data: projects } = useQuery({
    queryKey: ['projects'],
    queryFn: fetchProjects,
    enabled: open,
  });
  // Снимки платформы сюда не годятся: данных проектов в них нет (BKP-F14).
  const snapshotChoices = restoreSnapshotChoices(snapshots);

  const [snapshotId, setSnapshotId] = useState('');
  const [projectSlug, setProjectSlug] = useState('');
  const [subpath, setSubpath] = useState('');
  const [targetServerId, setTargetServerId] = useState(serverId);
  const [password, setPassword] = useState('');
  const [plan, setPlan] = useState<Awaited<ReturnType<typeof restoreDryRun>> | null>(null);

  const serverProjects = projects?.filter((p) => p.serverId === serverId) ?? [];

  const request = {
    snapshotId,
    projectSlug,
    ...(subpath.trim() ? { subpath: subpath.trim().replace(/^\/+/, '') } : {}),
    ...(targetServerId !== serverId ? { targetServerId } : {}),
  };

  const dryRun = useMutation({
    mutationFn: () => restoreDryRun(serverId, request),
    onSuccess: (p) => setPlan(p),
    onError: (e: Error) => {
      setPlan(null);
      toast.error(mutationErrorText(e, t('platformBackupsDryRunFailed')));
    },
  });

  const restore = useMutation({
    mutationFn: () => startRestore(serverId, { ...request, password }),
    onSuccess: () => {
      toast.success(t('platformBackupsRestoreQueued'));
      queryClient.invalidateQueries({ queryKey: ['restore-runs'] });
      // Карточка активных джобов должна подхватить restore сразу, не дожидаясь
      // дежурного 15-секундного опроса.
      queryClient.invalidateQueries({ queryKey: ['backup-active-jobs'] });
      onClose();
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformBackupsRestoreStartFailed'))),
  });

  const ready = snapshotId && projectSlug;

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{ru.platformBackupsRestoreTitle(serverName)}</DialogTitle>
          <DialogDescription>
            {t('platformBackupsRestoreHintBefore')}
            <code className="font-mono text-xs">shared/</code>
            {t('platformBackupsRestoreHintAfter')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>{t('platformBackupsSnapshotLabel')}</Label>
            <Select
              value={snapshotId}
              onValueChange={(v) => {
                setSnapshotId(v);
                setPlan(null);
              }}
            >
              <SelectTrigger>
                <SelectValue placeholder={t('platformBackupsSnapshotPlaceholder')} />
              </SelectTrigger>
              <SelectContent>
                {snapshotChoices.eligible.length ? (
                  [...snapshotChoices.eligible].reverse().map((s) => (
                    <SelectItem key={s.id} value={s.id}>
                      {restoreSnapshotLabel(s)}
                    </SelectItem>
                  ))
                ) : (
                  <SelectItem value="none" disabled>
                    {snapshotChoices.hiddenPlatform > 0
                      ? t('platformBackupsOnlyPlatformSnapshots')
                      : t('platformBackupsNoSnapshots')}
                  </SelectItem>
                )}
              </SelectContent>
            </Select>
            {snapshotChoices.hiddenPlatform > 0 && snapshotChoices.eligible.length > 0 && (
              <p className="text-xs text-muted-foreground">
                {ru.platformBackupsHiddenPlatform(snapshotChoices.hiddenPlatform)}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label>{t('platformBackupsProjectLabel')}</Label>
            <Select
              value={projectSlug}
              onValueChange={(v) => {
                setProjectSlug(v);
                setPlan(null);
              }}
            >
              <SelectTrigger>
                <SelectValue placeholder={t('platformBackupsProjectPlaceholder')} />
              </SelectTrigger>
              <SelectContent>
                {serverProjects.map((p) => (
                  <SelectItem key={p.id} value={p.name}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="restore-subpath">{t('platformBackupsSubpathLabel')}</Label>
            <Input
              id="restore-subpath"
              className="font-mono text-xs"
              placeholder={t('platformBackupsSubpathPlaceholder')}
              value={subpath}
              onChange={(e) => {
                setSubpath(e.target.value);
                setPlan(null);
              }}
            />
          </div>

          <div className="space-y-1.5">
            <Label>{t('platformBackupsTargetServer')}</Label>
            <Select
              value={targetServerId}
              onValueChange={(v) => {
                setTargetServerId(v);
                setPlan(null);
              }}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {servers?.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.name}
                    {s.id === serverId ? t('platformBackupsSourceSuffix') : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {targetServerId !== serverId && (
              <p className="text-xs text-muted-foreground">
                {t('platformBackupsTargetServerNote')}
              </p>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => dryRun.mutate()}
              disabled={!ready || dryRun.isPending}
            >
              {dryRun.isPending && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
              {t('platformBackupsDryRun')}
            </Button>
            {!plan && (
              <span className="text-xs text-muted-foreground">
                {t('platformBackupsDryRunFirst')}
              </span>
            )}
          </div>

          {plan && (
            <div className="space-y-1 rounded-md border border-border/60 bg-muted px-3 py-2 text-xs">
              <p>
                {t('platformBackupsPlanWillWrite')} <strong>{plan.files}</strong>{' '}
                {ru.platformBackupsPlanFiles(formatBytes(plan.bytes), plan.created)}{' '}
                {/* §6.17: «не меньше», когда список живых файлов собран
                    непривилегированно — невидимый файл считается созданным,
                    так что перезаписей на деле может быть больше. */}
                {plan.overwrittenIsLowerBound && t('platformBackupsPlanAtLeast')}
                <strong className={plan.overwritten ? 'text-status-warning' : ''}>
                  {plan.overwritten}
                </strong>
                {t('platformBackupsPlanNothingDeleted')}
              </p>
              {plan.overwrittenIsLowerBound && (
                <p className="text-micro text-muted-foreground">
                  {t('platformBackupsPlanLowerBoundBefore')} <code>harden-host.sh</code>
                  {t('platformBackupsPlanLowerBoundAfter')}
                </p>
              )}
              {plan.examples.length > 0 && (
                <p className="font-mono text-micro text-muted-foreground">
                  {plan.examples.join(' · ')}
                  {plan.files > plan.examples.length ? ' · …' : ''}
                </p>
              )}
              {/* §6.17: env-файлы отдельной строкой, а не примером в общей
                  куче. Восстановление целого shared/ откатывает секреты на
                  те, что лежали в снимке, — сайт пойдёт в базу со старым
                  паролем при полностью зелёном отчёте. */}
              {/* §6.17: симлинки — не статистика, а ПРИЧИНА будущего отказа:
                  fd-restore-apply отвергает всё дерево, найдя хоть одну
                  ссылку. План раньше о них молчал. */}
              {plan.symlinkCount > 0 && (
                <div className="text-status-error">
                  <p>
                    {t('platformBackupsSymlinksBefore')} <strong>{plan.symlinkCount}</strong>{' '}
                    {t('platformBackupsSymlinksAfter')}
                  </p>
                  <p className="font-mono text-micro">
                    {plan.symlinks.join(' · ')}
                    {plan.symlinkCount > plan.symlinks.length ? ' · …' : ''}
                  </p>
                </div>
              )}
              {plan.envFileCount > 0 && (
                <div className="text-status-warning">
                  <p>
                    {t('platformBackupsEnvFilesBefore')} <strong>{plan.envFileCount}</strong>{' '}
                    {t('platformBackupsEnvFilesAfter')}
                  </p>
                  <p className="font-mono text-micro">
                    {plan.envFiles.join(' · ')}
                    {plan.envFileCount > plan.envFiles.length ? ' · …' : ''}
                  </p>
                </div>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="restore-password">{t('platformBackupsAdminPassword')}</Label>
            <Input
              id="restore-password"
              type="password"
              autoComplete="current-password"
              placeholder={t('platformBackupsRestorePasswordPlaceholder')}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={restore.isPending}>
            {t('commonCancel')}
          </Button>
          <Button
            variant="destructive"
            disabled={!ready || !password || restore.isPending}
            onClick={() => restore.mutate()}
          >
            {restore.isPending ? t('platformBackupsRestoring') : t('platformBackupsRestore')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Журналы: прогоны бэкапа и восстановления
// ---------------------------------------------------------------------------

/**
 * §6.22 п.1: чек-лист бакета — то, что бакет ответил САМ.
 *
 * Object Lock GOVERNANCE на 25 дней владелец включил РУКАМИ 2026-09-02, и в
 * коде его не было вовсе: «включено» проверялось памятью и строкой runbook'а.
 * Панель эти настройки не включает (почему — в
 * `server/src/services/backup-bucket-checks.ts`), но обязана уметь сказать
 * правду. Спрашивается ПО КНОПКЕ, а не на каждом открытии страницы: это два
 * сетевых запроса к провайдеру за каждый сервер.
 */
const BUCKET_CHECK_LABELS: Record<string, string> = {
  versioning: t('platformBackupsCheckVersioning'),
  object_lock: t('platformBackupsCheckObjectLock'),
};

function BucketChecksCard({
  servers,
  statuses,
}: {
  servers: Server[] | undefined;
  statuses: (BackupServerStatus | undefined)[];
}) {
  // Спрашивать бакет имеет смысл только там, где бэкапы вообще настроены —
  // источник правды тот же, что у матрицы серверов выше.
  const configured = (servers ?? []).filter((_, i) => statuses[i]?.configured);
  const [serverId, setServerId] = useState<string>('');
  const target = serverId || configured[0]?.id || '';

  const checks = useQuery({
    queryKey: ['bucket-checks', target],
    queryFn: () => fetchBucketChecks(target),
    enabled: false,
  });

  if (configured.length === 0) return null;

  return (
    <Card className="overflow-hidden">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <ShieldCheck className="h-4 w-4 text-muted-foreground" />
          {t('platformBackupsBucketTitle')}
        </CardTitle>
        <CardDescription>{t('platformBackupsBucketHint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          {configured.length > 1 && (
            <Select value={target} onValueChange={setServerId}>
              <SelectTrigger className="w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {configured.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => void checks.refetch()}
            disabled={checks.isFetching || !target}
          >
            {checks.isFetching && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
            {t('platformBackupsBucketCheck')}
          </Button>
        </div>

        {checks.data && (
          <ul className="space-y-1 text-xs">
            {checks.data.checks.map((c) => (
              <li key={c.key} className="flex flex-wrap items-center gap-2">
                <span
                  className={cn(
                    'font-medium',
                    c.state === 'on' && 'text-status-success',
                    c.state === 'off' && 'text-status-warning',
                    c.state === 'unknown' && 'text-muted-foreground',
                  )}
                >
                  {c.state === 'on'
                    ? t('platformBackupsCheckOn')
                    : c.state === 'off'
                      ? t('platformBackupsCheckOff')
                      : t('platformBackupsCheckUnknown')}
                </span>
                <span>{BUCKET_CHECK_LABELS[c.key] ?? c.key}</span>
                {c.detail && <span className="text-micro text-muted-foreground">— {c.detail}</span>}
              </li>
            ))}
          </ul>
        )}
        {checks.isError && (
          <p className="text-xs text-status-error">
            {ru.platformBackupsBucketCheckFailed((checks.error as Error).message)}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function RunsHistoryCard({ servers }: { servers: Server[] | undefined }) {
  const [serverFilter, setServerFilter] = useState<string>('all');
  const { data: runs, isLoading } = useQuery({
    queryKey: ['backup-runs', serverFilter],
    queryFn: () =>
      fetchBackupRuns(
        serverFilter === 'all'
          ? { limit: RUNS_LIMIT }
          : { serverId: serverFilter, limit: RUNS_LIMIT },
      ),
  });

  const serverName = (id: string) => servers?.find((s) => s.id === id)?.name ?? id.slice(0, 8);

  return (
    <Card className="overflow-hidden">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <History className="h-4 w-4 text-muted-foreground" />
              {t('platformBackupsRunsTitle')}
            </CardTitle>
            <CardDescription>{ru.platformBackupsRunsHint(RUNS_LIMIT)}</CardDescription>
          </div>
          <Select value={serverFilter} onValueChange={setServerFilter}>
            <SelectTrigger className="h-8 w-44 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('platformBackupsAllServers')}</SelectItem>
              {servers?.map((s) => (
                <SelectItem key={s.id} value={s.id}>
                  {s.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </CardHeader>
      {/* Пять колонок (дата, сервер, слой, снимок — уже скрыт ниже md,
          прирост) не влезали в 375px и давали горизонтальный скролл внутри
          вертикально скроллящейся страницы. Ниже md — те же прогоны
          карточками (снимок в карточке ПОКАЗАН — в отличие от таблицы, где
          ему не было места даже на md); таблица остаётся прежней для md и
          выше. */}
      <div className="hidden md:block">
        <Table>
          <TableHeader>
            <TableRow className="border-border/60 hover:bg-transparent">
              <TableHead className="w-[160px]">{t('platformBackupsColDate')}</TableHead>
              <TableHead>{t('platformBackupsColServer')}</TableHead>
              <TableHead className="w-[180px]">{t('platformBackupsColLayer')}</TableHead>
              <TableHead className="hidden w-[90px] md:table-cell">
                {t('platformBackupsColSnapshot')}
              </TableHead>
              <TableHead className="w-[100px] text-right">
                {t('platformBackupsColGrowth')}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading && <SkeletonRows cols={5} />}

            {!isLoading && !runs?.length && (
              <EmptyRow
                colSpan={5}
                icon={Archive}
                title={t('platformBackupsNoRuns')}
                hint={t('platformBackupsEnableInMatrixHint')}
              />
            )}

            {runs?.map((r) => {
              // Провал показываем текстом, а не всплывающей подсказкой: причина,
              // которую видно только при наведении, на практике не видна никому.
              // Успех с текстом — предупреждение агента (BKP-F25), янтарное.
              const note = r.ok
                ? r.error
                : ru.platformBackupsRunFailedNote(
                    r.error ?? t('platformBackupsErrorNoDetails'),
                    r.exitCode ?? '?',
                  );

              return (
                <Fragment key={r.id}>
                  <TableRow className={cn('border-border/40', note && 'border-b-0')}>
                    <TableCell className="align-top text-xs whitespace-nowrap text-muted-foreground">
                      <span className="flex items-center gap-2">
                        <StatusIcon
                          status={r.ok ? (r.error ? 'warning' : 'success') : 'failed'}
                          className={
                            r.ok
                              ? r.error
                                ? 'text-status-warning'
                                : 'text-status-success'
                              : 'text-status-error'
                          }
                        />
                        {new Date(r.startedAt).toLocaleString('ru-RU')}
                      </span>
                    </TableCell>
                    <TableCell className="align-top">{serverName(r.serverId)}</TableCell>
                    <TableCell className="align-top">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <LayerTag instance={r.instance} />
                        {r.predeploy && <PredeployBadge />}
                      </span>
                    </TableCell>
                    <TableCell className="hidden align-top md:table-cell">
                      {r.snapshotId ? (
                        <code className="font-mono text-xs text-muted-foreground">
                          {r.snapshotId.slice(0, 8)}
                        </code>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className="align-top text-right font-mono text-xs text-muted-foreground">
                      {r.ok ? `+${formatBytes(r.bytesAdded)}` : '—'}
                    </TableCell>
                  </TableRow>
                  {note && (
                    <TableRow className="border-border/40 hover:bg-transparent">
                      <TableCell colSpan={5} className="pt-0">
                        <p
                          className={cn(
                            'text-micro leading-snug',
                            r.ok ? 'text-status-warning' : 'text-status-error',
                          )}
                        >
                          {note}
                        </p>
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              );
            })}
          </TableBody>
        </Table>
      </div>

      <div className="space-y-2 p-4 md:hidden">
        {isLoading &&
          Array.from({ length: 3 }).map((_, i) => (
            <Card key={i} className="space-y-2 p-3">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-4 w-full" />
            </Card>
          ))}

        {!isLoading && !runs?.length && (
          <Card className="flex flex-col items-center gap-3 py-10 text-center text-muted-foreground">
            <Archive className="h-10 w-10 opacity-20" />
            <div>
              <p className="font-medium">{t('platformBackupsNoRuns')}</p>
              <p className="text-xs">{t('platformBackupsEnableInMatrixHint')}</p>
            </div>
          </Card>
        )}

        {runs?.map((r) => {
          const note = r.ok
            ? r.error
            : ru.platformBackupsRunFailedNote(
                r.error ?? t('platformBackupsErrorNoDetails'),
                r.exitCode ?? '?',
              );

          return (
            <Card key={r.id} className="p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-xs text-muted-foreground">
                  <StatusIcon
                    status={r.ok ? (r.error ? 'warning' : 'success') : 'failed'}
                    className={
                      r.ok
                        ? r.error
                          ? 'text-status-warning'
                          : 'text-status-success'
                        : 'text-status-error'
                    }
                  />
                  {new Date(r.startedAt).toLocaleString('ru-RU')}
                </span>
                <span className="font-mono text-xs text-muted-foreground">
                  {r.ok ? `+${formatBytes(r.bytesAdded)}` : '—'}
                </span>
              </div>
              <p className="mt-1.5 text-sm">{serverName(r.serverId)}</p>
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                <LayerTag instance={r.instance} />
                {r.predeploy && <PredeployBadge />}
                {r.snapshotId && (
                  <code className="font-mono text-micro text-muted-foreground">
                    {r.snapshotId.slice(0, 8)}
                  </code>
                )}
              </div>
              {note && (
                <p
                  className={cn(
                    'mt-1.5 text-micro leading-snug',
                    r.ok ? 'text-status-warning' : 'text-status-error',
                  )}
                >
                  {note}
                </p>
              )}
            </Card>
          );
        })}
      </div>
    </Card>
  );
}

function RestoreRunsCard({ servers }: { servers: Server[] | undefined }) {
  const { data: runs } = useQuery({
    queryKey: ['restore-runs'],
    queryFn: () => fetchRestoreRuns(),
  });
  if (!runs?.length) return null;
  const serverName = (id: string) => servers?.find((s) => s.id === id)?.name ?? id.slice(0, 8);

  return (
    <Card className="overflow-hidden">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <RotateCcw className="h-4 w-4 text-muted-foreground" />
          {t('platformBackupsRestoreRunsTitle')}
        </CardTitle>
        <CardDescription>{t('platformBackupsRestoreRunsHint')}</CardDescription>
      </CardHeader>
      {/* Три колонки, но «Итог» (w-[40%], сюда попадают числа файлов и текст
          провала) не влезала в 375px — живой прогон 07.09.2026: колонка
          обрезалась целиком. Ниже md — те же восстановления карточками,
          таблица остаётся прежней для md и выше. */}
      <div className="hidden md:block">
        <Table>
          <TableHeader>
            <TableRow className="border-border/60 hover:bg-transparent">
              <TableHead className="w-[150px]">{t('platformBackupsColDate')}</TableHead>
              <TableHead>{t('platformBackupsColRestored')}</TableHead>
              <TableHead className="w-[40%]">{t('platformBackupsColOutcome')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {runs.map((r) => (
              <TableRow key={r.id} className="border-border/40">
                <TableCell className="align-top text-xs text-muted-foreground">
                  <span className="flex items-center gap-2">
                    <StatusIcon
                      status={r.ok ? 'success' : 'failed'}
                      className={r.ok ? 'text-status-success' : 'text-status-error'}
                    />
                    {new Date(r.startedAt).toLocaleString('ru-RU')}
                  </span>
                </TableCell>
                <TableCell className="align-top">
                  <span className="font-mono text-xs">
                    {r.projectSlug}
                    {r.subpath ? `/${r.subpath}` : ''}
                  </span>
                  {r.serverId !== r.targetServerId && (
                    <div className="text-micro text-muted-foreground">
                      {ru.platformBackupsToServer(serverName(r.targetServerId))}
                    </div>
                  )}
                </TableCell>
                <TableCell className="align-top text-xs text-muted-foreground">
                  {r.ok && r.filesRestored !== null ? (
                    <>
                      {ru.platformBackupsFilesRestored(
                        r.filesRestored,
                        formatBytes(r.bytesRestored),
                      )}
                      {/* §6.17: «создано/перезаписано» — единственное место, где
                          видно, что план dry-run'а разошёлся с фактом. Прогоны
                          старше миграции 0032 этих чисел не имеют. */}
                      {r.filesOverwritten !== null && (
                        <div className="text-micro">
                          {ru.platformBackupsCreatedOverwritten(
                            r.filesCreated ?? 0,
                            r.filesOverwritten,
                          )}
                        </div>
                      )}
                      {r.details && (
                        <div className="text-micro text-status-warning">{r.details}</div>
                      )}
                    </>
                  ) : (
                    <span className="text-status-error">
                      {r.stageFailed ?? t('platformBackupsFailure')}
                      {r.details ? ` — ${r.details}` : ''}
                    </span>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <div className="space-y-2 p-4 md:hidden">
        {runs.map((r) => (
          <Card key={r.id} className="p-3">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <StatusIcon
                status={r.ok ? 'success' : 'failed'}
                className={r.ok ? 'text-status-success' : 'text-status-error'}
              />
              {new Date(r.startedAt).toLocaleString('ru-RU')}
            </div>
            <p className="mt-1.5 break-all font-mono text-xs">
              {r.projectSlug}
              {r.subpath ? `/${r.subpath}` : ''}
            </p>
            {r.serverId !== r.targetServerId && (
              <p className="text-micro text-muted-foreground">
                {ru.platformBackupsToServer(serverName(r.targetServerId))}
              </p>
            )}
            <div className="mt-1.5 text-xs text-muted-foreground">
              {r.ok && r.filesRestored !== null ? (
                <>
                  {ru.platformBackupsFilesRestored(r.filesRestored, formatBytes(r.bytesRestored))}
                  {r.filesOverwritten !== null && (
                    <div className="text-micro">
                      {ru.platformBackupsCreatedOverwritten(
                        r.filesCreated ?? 0,
                        r.filesOverwritten,
                      )}
                    </div>
                  )}
                  {r.details && <div className="text-micro text-status-warning">{r.details}</div>}
                </>
              ) : (
                <span className="text-status-error">
                  {r.stageFailed ?? t('platformBackupsFailure')}
                  {r.details ? ` — ${r.details}` : ''}
                </span>
              )}
            </div>
          </Card>
        ))}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Вкладка «Состояние»
// ---------------------------------------------------------------------------

function StateTab({ canManage }: { canManage: boolean }) {
  const { data: servers } = useQuery({ queryKey: ['servers'], queryFn: fetchServers });
  const { statuses, isLoading } = useServerStatuses(servers);

  return (
    <div className="space-y-6">
      <SummaryTiles statuses={statuses} isLoading={isLoading && !servers} />
      <HealthAlerts />
      <ActiveJobsCard />
      <ServerMatrixCard
        servers={servers}
        statuses={statuses}
        isLoading={!servers}
        canManage={canManage}
      />
      <BucketChecksCard servers={servers} statuses={statuses} />
      <RunsHistoryCard servers={servers} />
      <RestoreRunsCard servers={servers} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Вкладка «Настройка»
// ---------------------------------------------------------------------------

/**
 * Один чек-лист вместо четырёх янтарных плашек.
 *
 * Раньше «положи это в менеджер паролей» повторялось трижды в трёх карточках
 * (пароль-фраза, ENCRYPTION_KEY, приватный ключ владельца) — тремя одинаковыми
 * на вид блоками в разных углах страницы. Когда четверть экрана янтарная
 * всегда, янтарный перестаёт что-либо значить. Здесь то же самое собрано в
 * список, по которому можно пройтись сверху вниз.
 */
/**
 * Диалог раскрытия секретов восстановления (PLT-F16).
 *
 * Живой прогон 2026-09-03: владелец не смог назвать ни пароль-фразу, ни
 * `ENCRYPTION_KEY`. Продукт требовал записать их в менеджер паролей ровно
 * один раз — в момент установки — и второго шанса не давал: поля показывали
 * маску, по клику она исчезала, и узнать значение было нельзя никак.
 *
 * Раскрытое НЕ попадает в форму хранилища ниже по странице: она уходит на
 * сервер при сохранении, и просмотр старого секрета не должен уметь тихо его
 * переписать (то же правило, что у PAT и env-секретов — `docs/map/security.md`).
 * Поэтому диалог держит значения в своём состоянии и забывает их при закрытии.
 */
function RevealSecretsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [shown, setShown] = useState<{ passphrase: string; encryptionKey: string } | null>(null);

  const reveal = useMutation({
    mutationFn: () => revealBackupSecrets(password),
    onSuccess: (d) => setShown(d),
    onError: (err) => toast.error(mutationErrorText(err, t('platformBackupsRevealFailed'))),
  });

  const close = () => {
    setPassword('');
    setShown(null);
    onClose();
  };

  const rows = shown
    ? [
        {
          label: t('platformBackupsPassphraseLabel'),
          value: shown.passphrase,
          empty: t('platformBackupsPassphraseMissing'),
        },
        {
          // Имя переменной окружения с диска клиента — не подпись: его ищут
          // грепом в `.env`, и в словаре ему не место.
          label: 'ENCRYPTION_KEY',
          value: shown.encryptionKey,
          empty: t('platformBackupsEncKeyMissing'),
        },
      ]
    : [];

  return (
    <Dialog open={open} onOpenChange={(v) => !v && close()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('platformBackupsRevealTitle')}</DialogTitle>
          <DialogDescription>{t('platformBackupsRevealHint')}</DialogDescription>
        </DialogHeader>

        {shown ? (
          <div className="space-y-3">
            {rows.map((r) => (
              <div key={r.label} className="space-y-1">
                <Label className="text-xs text-muted-foreground">{r.label}</Label>
                {r.value ? (
                  <code className="block overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-muted px-3 py-2 font-mono text-xs">
                    {r.value}
                  </code>
                ) : (
                  <p className="text-xs text-status-warning">{r.empty}</p>
                )}
              </div>
            ))}
            <Alert variant="warning">
              <ShieldAlert className="h-4 w-4" />
              <AlertDescription>{t('platformBackupsRevealAudited')}</AlertDescription>
            </Alert>
          </div>
        ) : (
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (password) reveal.mutate();
            }}
          >
            <Label htmlFor="reveal-password">{t('platformBackupsAdminPassword')}</Label>
            <Input
              id="reveal-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t('platformBackupsConfirmItsYou')}
              autoFocus
            />
          </form>
        )}

        <DialogFooter>
          {shown ? (
            <>
              <Button
                variant="outline"
                onClick={() =>
                  void copyWithToast(
                    `backup passphrase: ${shown.passphrase}\nENCRYPTION_KEY: ${shown.encryptionKey}`,
                  )
                }
              >
                {t('platformBackupsCopyBoth')}
              </Button>
              <Button onClick={close}>{t('platformBackupsDone')}</Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={close} disabled={reveal.isPending}>
                {t('commonCancel')}
              </Button>
              <Button disabled={!password || reveal.isPending} onClick={() => reveal.mutate()}>
                {reveal.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {t('platformBackupsReveal')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SecretsChecklistCard() {
  const [revealOpen, setRevealOpen] = useState(false);
  const items = [
    {
      name: t('platformBackupsPassphraseLabel'),
      why: t('platformBackupsSecretPassphraseWhy'),
    },
    {
      // Путь к `.env` на диске клиента приходит аргументом, а не из словаря:
      // перевести его — отправить владельца искать несуществующий файл.
      name: ru.platformBackupsSecretEncKeyName('/opt/frostdeploy/.env'),
      why: t('platformBackupsSecretEncKeyWhy'),
    },
    {
      name: t('platformBackupsSecretOwnerKeyName'),
      // `meta/*.sealed` — раскладка внутри бакета, её тоже передаём.
      why: ru.platformBackupsSecretOwnerKeyWhy('meta/*.sealed'),
    },
  ];

  return (
    <Card className="border-status-warning/40">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base text-status-warning">
          <ShieldAlert className="h-4 w-4" />
          {t('platformBackupsChecklistTitle')}
        </CardTitle>
        <CardDescription>
          {t('platformBackupsChecklistHintBefore')} <em>{t('platformBackupsChecklistNow')}</em>
          {t('platformBackupsChecklistHintAfter')}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ol className="space-y-2.5 text-sm">
          {items.map((item, i) => (
            <li key={item.name} className="flex gap-3">
              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-status-warning/12 font-mono text-micro text-status-warning">
                {i + 1}
              </span>
              <span>
                <span className="font-medium">{item.name}</span>
                <span className="text-muted-foreground"> — {item.why}</span>
              </span>
            </li>
          ))}
        </ol>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button size="sm" variant="outline" onClick={() => setRevealOpen(true)}>
            <KeyRound className="mr-1.5 h-3.5 w-3.5" />
            {t('platformBackupsShowFirstTwo')}
          </Button>
          <span className="text-xs text-muted-foreground">
            {t('platformBackupsShowFirstTwoNote')}
          </span>
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          {t('platformBackupsSeeDocs')}{' '}
          <code className="font-mono">docs/runbooks/07-restore.md</code> {t('platformBackupsAnd')}{' '}
          <code className="font-mono">docs/runbooks/08-secrets.md</code>.
        </p>
      </CardContent>

      <RevealSecretsDialog open={revealOpen} onClose={() => setRevealOpen(false)} />
    </Card>
  );
}

/**
 * Диалог восстановления панели из офлайн-копии — самая опасная кнопка
 * продукта и, по плану зоны (BKP-14), ни разу не проверенная живьём.
 *
 * Что изменилось по сравнению с прежним видом: красная кнопка ушла из каждой
 * строки списка (опасность принадлежит диалогу, а не перечню), а сам диалог
 * наконец называет две вещи, которых в нём не было и которые как раз и решают
 * исход катастрофы: копия несёт ТОЛЬКО базу панели (данные сайтов лежат в
 * другом контуре) и расшифровывается только тем же ENCRYPTION_KEY.
 */
function PanelRestoreDialog({
  target,
  onClose,
}: {
  target: BackupObject | null;
  onClose: () => void;
}) {
  const [password, setPassword] = useState('');

  const restore = useMutation({
    mutationFn: ({ key, password: pw }: { key: string; password: string }) =>
      restoreBackup(key, pw),
    onSuccess: () => {
      toast.success(t('platformBackupsPanelRestoreStarted'));
      setPassword('');
      onClose();
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformBackupsPanelRestoreFailed'))),
  });

  const close = () => {
    setPassword('');
    onClose();
  };

  return (
    <Dialog open={target !== null} onOpenChange={(v) => !v && close()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('platformBackupsPanelRestoreTitle')}</DialogTitle>
          <DialogDescription>{t('platformBackupsPanelRestoreHint')}</DialogDescription>
        </DialogHeader>

        {target && (
          <div className="space-y-3">
            <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 rounded-md border border-border/60 bg-muted px-3 py-2.5 text-xs">
              <span className="text-muted-foreground">{t('platformBackupsCopyFrom')}</span>
              <span>{new Date(target.date).toLocaleString('ru-RU')}</span>
              <span className="text-muted-foreground">{t('platformBackupsCopySize')}</span>
              <span className="font-mono">{formatBytes(target.size)}</span>
              <span className="text-muted-foreground">{t('platformBackupsCopyObject')}</span>
              <span className="truncate font-mono">{target.key}</span>
            </div>

            <Alert variant="warning">
              <ShieldAlert className="h-4 w-4" />
              <AlertDescription className="space-y-1.5">
                <p>
                  {t('platformBackupsPanelOnlyBefore')}{' '}
                  <strong>{t('platformBackupsPanelOnlyStrong')}</strong>
                  {t('platformBackupsPanelOnlyAfter')}
                </p>
                <p>
                  {t('platformBackupsSameKeyBefore')}{' '}
                  <code className="font-mono">ENCRYPTION_KEY</code>
                  {t('platformBackupsSameKeyAfter')}
                </p>
              </AlertDescription>
            </Alert>

            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (password) restore.mutate({ key: target.key, password });
              }}
            >
              <Label htmlFor="restore-panel-password">{t('platformBackupsAdminPassword')}</Label>
              <Input
                id="restore-panel-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={t('platformBackupsConfirmWithPassword')}
                autoFocus
              />
            </form>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={restore.isPending}>
            {t('commonCancel')}
          </Button>
          <Button
            variant="destructive"
            disabled={!password || restore.isPending}
            onClick={() => target && restore.mutate({ key: target.key, password })}
          >
            {restore.isPending ? t('platformBackupsRestoring') : t('platformBackupsReplacePanelDb')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Офлайн-копия панели: список копий и настройки хранилища в ОДНОЙ карточке.
 * Раньше это были две карточки, обе озаглавленные так, что связь между ними
 * приходилось угадывать («Офлайн-копия панели (S3)» и просто «Бэкапы»).
 */
function OfflineCopyCard() {
  const queryClient = useQueryClient();
  const { data: cfg, isLoading } = useQuery({
    queryKey: ['backup-config'],
    queryFn: fetchBackupConfig,
  });
  const { data: backups, isLoading: listLoading } = useQuery({
    queryKey: ['backups'],
    queryFn: fetchBackups,
    enabled: !!cfg?.configured,
  });

  const [restoreTarget, setRestoreTarget] = useState<BackupObject | null>(null);
  const [storageOpen, setStorageOpen] = useState(false);
  // Ненастроенное хранилище раскрыто само: сворачивать форму, которую ещё не
  // заполняли, значит прятать единственное, что здесь сейчас можно сделать.
  useEffect(() => {
    if (cfg && !cfg.configured) setStorageOpen(true);
  }, [cfg]);

  const [form, setForm] = useState({
    endpoint: '',
    region: 'ru-central-1',
    bucket: '',
    accessKey: '',
    secretKey: '',
    passphrase: '',
    password: '',
  });

  useEffect(() => {
    if (cfg) {
      setForm({
        endpoint: cfg.endpoint,
        region: cfg.region,
        bucket: cfg.bucket,
        accessKey: cfg.accessKey, // mask or ''
        secretKey: cfg.secretKey,
        passphrase: cfg.passphrase,
        password: '',
      });
    }
  }, [cfg]);

  const save = useMutation({
    mutationFn: () =>
      saveBackupConfig({
        endpoint: form.endpoint,
        region: form.region,
        bucket: form.bucket,
        // Only send secrets the user actually changed (not the mask)
        ...(form.accessKey && form.accessKey !== MASK ? { accessKey: form.accessKey } : {}),
        ...(form.secretKey && form.secretKey !== MASK ? { secretKey: form.secretKey } : {}),
        ...(form.passphrase && form.passphrase !== MASK ? { passphrase: form.passphrase } : {}),
        password: form.password,
      }),
    onSuccess: () => {
      setForm((current) => ({ ...current, password: '' }));
      queryClient.invalidateQueries({ queryKey: ['backup-config'] });
      queryClient.invalidateQueries({ queryKey: ['backups'] });
      toast.success(t('platformBackupsConfigSaved'));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformBackupsConfigSaveFailed'))),
  });

  const test = useMutation({
    mutationFn: testBackupConnection,
    onSuccess: (r) =>
      r.ok
        ? toast.success(t('platformBackupsStorageOk'))
        : toast.error(ru.platformBackupsStorageFailed(r.error)),
    onError: (err) => toast.error(mutationErrorText(err, t('platformBackupsStorageTestFailed'))),
  });

  const backupNow = useMutation({
    mutationFn: createBackup,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['backups'] });
      toast.success(t('platformBackupsCopyCreated'));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformBackupsCopyCreateFailed'))),
  });

  if (isLoading) return <Skeleton className="h-72 w-full rounded-lg" />;

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-[34rem]">
            <CardTitle className="flex items-center gap-2 text-base">
              <Upload className="h-4 w-4 text-muted-foreground" />
              {t('platformBackupsOfflineTitle')}
            </CardTitle>
            <CardDescription>{t('platformBackupsOfflineHint')}</CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <TonePill tone={cfg?.configured ? 'ok' : 'warn'}>
              {cfg?.configured ? t('platformBackupsConfigured') : t('platformBackupsUnconfigured')}
            </TonePill>
            {cfg?.configured && (
              <Button size="sm" onClick={() => backupNow.mutate()} disabled={backupNow.isPending}>
                {backupNow.isPending ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Upload className="mr-1.5 h-3.5 w-3.5" />
                )}
                {t('platformBackupsMakeCopy')}
              </Button>
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {cfg?.configured && (
          <>
            {/* Три колонки (копия, размер, действие) вроде бы узкие, но
                кнопка «Восстановить…» (w-[150px]) вместе с датой не влезала
                в 375px — живой прогон 07.09.2026. Ниже md — те же копии
                карточками, таблица остаётся прежней для md и выше. */}
            <div className="hidden overflow-hidden rounded-md border border-border/60 md:block">
              <Table>
                <TableHeader>
                  <TableRow className="border-border/60 hover:bg-transparent">
                    <TableHead>{t('platformBackupsColCopy')}</TableHead>
                    <TableHead className="w-[110px]">{t('platformBackupsCopySize')}</TableHead>
                    <TableHead className="w-[150px] text-right">
                      {t('platformBackupsColAction')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {listLoading && <SkeletonRows cols={3} rows={3} />}
                  {!listLoading && !backups?.length && (
                    <EmptyRow
                      colSpan={3}
                      icon={Upload}
                      title={t('platformBackupsNoCopies')}
                      hint={t('platformBackupsNoCopiesHint')}
                    />
                  )}
                  {backups?.map((b) => (
                    <TableRow key={b.key} className="border-border/40">
                      <TableCell className="text-sm">
                        {new Date(b.date).toLocaleString('ru-RU')}
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">
                        {formatBytes(b.size)}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button variant="outline" size="sm" onClick={() => setRestoreTarget(b)}>
                          <Download className="mr-1.5 h-3.5 w-3.5" />
                          {t('platformBackupsRestoreEllipsis')}
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            <div className="space-y-2 md:hidden">
              {listLoading &&
                Array.from({ length: 3 }).map((_, i) => (
                  <Card key={i} className="space-y-2 p-3">
                    <Skeleton className="h-4 w-32" />
                    <Skeleton className="h-4 w-20" />
                  </Card>
                ))}

              {!listLoading && !backups?.length && (
                <Card className="flex flex-col items-center gap-3 py-10 text-center text-muted-foreground">
                  <Upload className="h-10 w-10 opacity-20" />
                  <div>
                    <p className="font-medium">{t('platformBackupsNoCopies')}</p>
                    <p className="text-xs">{t('platformBackupsNoCopiesHint')}</p>
                  </div>
                </Card>
              )}

              {backups?.map((b) => (
                <Card key={b.key} className="flex items-center justify-between gap-2 p-3">
                  <div className="min-w-0">
                    <p className="text-sm">{new Date(b.date).toLocaleString('ru-RU')}</p>
                    <p className="font-mono text-xs text-muted-foreground">{formatBytes(b.size)}</p>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    className="shrink-0"
                    onClick={() => setRestoreTarget(b)}
                  >
                    <Download className="mr-1.5 h-3.5 w-3.5" />
                    {t('platformBackupsRestoreEllipsis')}
                  </Button>
                </Card>
              ))}
            </div>
          </>
        )}

        <Collapsible open={storageOpen} onOpenChange={setStorageOpen}>
          <CollapsibleTrigger className="flex w-full items-center gap-2 rounded-md border border-border/60 px-3 py-2 text-left text-sm font-medium text-muted-foreground transition-colors hover:text-foreground">
            <HardDrive className="h-4 w-4 shrink-0" />
            <span className="flex-1">{t('platformBackupsStorageSection')}</span>
            <span className="font-mono text-xs">
              {cfg?.configured ? `${cfg.bucket} · ${cfg.region}` : t('platformBackupsNotFilled')}
            </span>
          </CollapsibleTrigger>
          <CollapsibleContent className="space-y-4 pt-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="endpoint">{t('platformBackupsEndpoint')}</Label>
                <Input
                  id="endpoint"
                  className="font-mono text-xs"
                  placeholder={t('platformBackupsEndpointPlaceholder')}
                  value={form.endpoint}
                  onChange={(e) => setForm((p) => ({ ...p, endpoint: e.target.value.trim() }))}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="region">{t('platformBackupsRegion')}</Label>
                <Input
                  id="region"
                  className="font-mono text-xs"
                  value={form.region}
                  onChange={(e) => setForm((p) => ({ ...p, region: e.target.value.trim() }))}
                />
                <p className="text-xs text-muted-foreground">
                  {t('platformBackupsRegionCloudRu')}{' '}
                  <code className="font-mono">ru-central-1</code>
                  {t('platformBackupsRegionYandex')} <code className="font-mono">ru-central1</code>
                  {t('platformBackupsRegionTimeweb')} <code className="font-mono">ru-1</code>
                </p>
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="bucket">{t('platformBackupsBucket')}</Label>
              {/* §3.45: имя бакета — СВОБОДНЫЙ текст, который набирает
                  владелец, а не имя на диске и не поле контракта (рамка —
                  `packages/shared/src/constants/brand.ts`). Значит, и подсказка
                  обязана звучать текущим именем продукта. */}
              <Input
                id="bucket"
                className="font-mono text-xs"
                placeholder="freimdeploy-backups"
                value={form.bucket}
                onChange={(e) => setForm((p) => ({ ...p, bucket: e.target.value.trim() }))}
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="accessKey">{t('platformBackupsAccessKey')}</Label>
                <Input
                  id="accessKey"
                  className="font-mono text-xs"
                  value={form.accessKey}
                  onChange={(e) => setForm((p) => ({ ...p, accessKey: e.target.value }))}
                  onFocus={(e) =>
                    e.target.value === MASK && setForm((p) => ({ ...p, accessKey: '' }))
                  }
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="secretKey">{t('platformBackupsSecretKey')}</Label>
                <Input
                  id="secretKey"
                  type="password"
                  value={form.secretKey}
                  onChange={(e) => setForm((p) => ({ ...p, secretKey: e.target.value }))}
                  onFocus={(e) =>
                    e.target.value === MASK && setForm((p) => ({ ...p, secretKey: '' }))
                  }
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="passphrase">{t('platformBackupsPassphraseLabel')}</Label>
              <Input
                id="passphrase"
                type="password"
                placeholder={t('platformBackupsPassphrasePlaceholder')}
                value={form.passphrase}
                onChange={(e) => setForm((p) => ({ ...p, passphrase: e.target.value }))}
                onFocus={(e) =>
                  e.target.value === MASK && setForm((p) => ({ ...p, passphrase: '' }))
                }
              />
              {/* Куда её записать и почему — пункт 1 чек-листа наверху вкладки;
                  здесь только напоминание, чтобы не разводить третью копию
                  одного и того же янтарного текста. */}
              <p className="text-xs text-muted-foreground">{t('platformBackupsPassphraseNote')}</p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="backup-current-password">
                {t('platformSettingsCurrentPassword')}
              </Label>
              <Input
                id="backup-current-password"
                type="password"
                autoComplete="current-password"
                value={form.password}
                onChange={(e) => setForm((p) => ({ ...p, password: e.target.value }))}
              />
            </div>
            <div className="flex gap-2 pt-1">
              <Button onClick={() => save.mutate()} disabled={save.isPending || !form.password}>
                {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {t('commonSave')}
              </Button>
              <Button
                variant="outline"
                onClick={() => test.mutate()}
                disabled={test.isPending || !cfg?.configured}
              >
                {test.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                {t('platformBackupsTestConnection')}
              </Button>
            </div>
          </CollapsibleContent>
        </Collapsible>
      </CardContent>

      <PanelRestoreDialog target={restoreTarget} onClose={() => setRestoreTarget(null)} />
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Owner sealed-box key (stage 8): sealed password copies in the buckets
// ---------------------------------------------------------------------------

function OwnerKeySection() {
  const queryClient = useQueryClient();
  const { data: ownerKey } = useQuery({ queryKey: ['owner-key'], queryFn: fetchOwnerKey });
  const [keyInput, setKeyInput] = useState('');
  useEffect(() => {
    if (ownerKey) setKeyInput(ownerKey.publicKey);
  }, [ownerKey]);

  const save = useMutation({
    mutationFn: () => saveOwnerKey(keyInput.trim()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['owner-key'] });
      toast.success(
        keyInput.trim() ? t('platformBackupsOwnerKeySaved') : t('platformBackupsOwnerKeyCleared'),
      );
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformBackupsOwnerKeySaveFailed'))),
  });

  const sealNow = useMutation({
    mutationFn: sealAllPasswords,
    onSuccess: (r) => {
      if (r.sealed.length) toast.success(ru.platformBackupsSealed(r.sealed.join(', ')));
      if (r.skipped.length)
        toast.warning(
          ru.platformBackupsSealSkipped(
            r.skipped.map((s) => `${s.target} (${s.reason})`).join('; '),
          ),
        );
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformBackupsSealFailed'))),
  });

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-[34rem]">
            <CardTitle className="flex items-center gap-2 text-base">
              <KeyRound className="h-4 w-4 text-muted-foreground" />
              {t('platformBackupsOwnerKeyTitle')}
            </CardTitle>
            <CardDescription>{t('platformBackupsOwnerKeyHint')}</CardDescription>
          </div>
          <TonePill tone={ownerKey?.configured ? 'ok' : 'none'}>
            {ownerKey?.configured ? t('platformBackupsKeySet') : t('platformBackupsKeyMissing')}
          </TonePill>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="space-y-2">
          <Label htmlFor="owner-key">{t('platformBackupsPublicKeyLabel')}</Label>
          {/* Имя утилиты с диска клиента — аргументом, не строкой словаря. */}
          <Input
            id="owner-key"
            className="font-mono text-xs"
            placeholder={ru.platformBackupsPublicKeyPlaceholder('fd-unseal --gen-key')}
            value={keyInput}
            onChange={(e) => setKeyInput(e.target.value.trim().toLowerCase())}
          />
          <p className="text-xs text-muted-foreground">
            {t('platformBackupsGenPairBefore')} <strong>{t('platformBackupsOffline')}</strong>
            {t('platformBackupsGenPairColon')}{' '}
            <code className="font-mono">node tools/fd-unseal.js --gen-key</code>{' '}
            {t('platformBackupsGenPairAfter')}
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            size="sm"
            onClick={() => save.mutate()}
            disabled={save.isPending || (keyInput !== '' && !/^[0-9a-f]{64}$/.test(keyInput))}
          >
            {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {t('commonSave')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => sealNow.mutate()}
            disabled={sealNow.isPending || !ownerKey?.configured}
          >
            {sealNow.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {t('platformBackupsSealNow')}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Monitoring & alerts (stage 7, task 5): deadman/webhook URLs, watchdog bearer
// token, IP-whitelist warning (ROADMAP §6.8 debt).
//
// Вердикт здоровья отсюда уехал на вкладку «Состояние»: он отвечает на вопрос
// «как дела», а не «куда слать тревоги», и пять карточек вглубь настроек его
// никто не искал.
// ---------------------------------------------------------------------------

function MonitoringSection() {
  const queryClient = useQueryClient();
  const { data: alertsCfg } = useQuery({
    queryKey: ['backup-alerts-config'],
    queryFn: fetchAlertsConfig,
  });
  const { data: ipWhitelist } = useQuery({
    queryKey: ['ip-whitelist'],
    queryFn: fetchIpWhitelist,
  });

  const [form, setForm] = useState({ deadmanUrl: '', webhookUrl: '' });
  useEffect(() => {
    if (alertsCfg) setForm({ deadmanUrl: alertsCfg.deadmanUrl, webhookUrl: alertsCfg.webhookUrl });
  }, [alertsCfg]);

  const save = useMutation({
    mutationFn: () =>
      saveAlertsConfig({
        // Mask-convention (same as the storage form): the mask means
        // "unchanged", '' clears, a real URL sets. Both fields always sent —
        // each is independently guarded by the mask, so this never overwrites
        // blindly.
        deadmanUrl: form.deadmanUrl,
        webhookUrl: form.webhookUrl,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['backup-alerts-config'] });
      toast.success(t('platformBackupsAlertsSaved'));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformBackupsAlertsSaveFailed'))),
  });

  // Проверка каналов: настроить алерт и не проверить его — то же, что не
  // настроить. Ответ различает «канал не задан» (null) и «не доставилось».
  const testChannels = useMutation({
    mutationFn: testAlertChannels,
    onSuccess: ({ deadman, webhook }) => {
      const parts: string[] = [];
      if (deadman !== null)
        parts.push(deadman ? t('platformBackupsDeadmanOk') : t('platformBackupsDeadmanBad'));
      if (webhook !== null)
        parts.push(webhook ? t('platformBackupsWebhookOk') : t('platformBackupsWebhookBad'));
      const text = ru.platformBackupsTestMessage(parts.join(', '));
      if (deadman === false || webhook === false) toast.error(text);
      else toast.success(ru.platformBackupsTestSent(text));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformBackupsAlertTestFailed'))),
  });

  const [issuedToken, setIssuedToken] = useState<string | null>(null);
  const issueToken = useMutation({
    mutationFn: generateHealthToken,
    onSuccess: ({ token }) => setIssuedToken(token),
    onError: (err) => toast.error(mutationErrorText(err, t('platformBackupsTokenIssueFailed'))),
  });

  const whitelistActive = (ipWhitelist?.list.length ?? 0) > 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Bell className="h-4 w-4 text-muted-foreground" />
          {t('platformBackupsMonitoringTitle')}
        </CardTitle>
        <CardDescription>{t('platformBackupsMonitoringHint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="deadman-url">{t('platformBackupsDeadmanUrl')}</Label>
            <Input
              id="deadman-url"
              className="font-mono text-xs"
              placeholder={t('platformBackupsDeadmanPlaceholder')}
              value={form.deadmanUrl}
              onChange={(e) => setForm((p) => ({ ...p, deadmanUrl: e.target.value.trim() }))}
              onFocus={(e) => e.target.value === MASK && setForm((p) => ({ ...p, deadmanUrl: '' }))}
            />
            <p className="text-xs text-muted-foreground">{t('platformBackupsDeadmanNote')}</p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="webhook-url">{t('platformBackupsAlertWebhook')}</Label>
            <Input
              id="webhook-url"
              className="font-mono text-xs"
              placeholder={t('platformBackupsAlertWebhookPlaceholder')}
              value={form.webhookUrl}
              onChange={(e) => setForm((p) => ({ ...p, webhookUrl: e.target.value.trim() }))}
              onFocus={(e) => e.target.value === MASK && setForm((p) => ({ ...p, webhookUrl: '' }))}
            />
            <p className="text-xs text-muted-foreground">{t('platformBackupsAlertWebhookNote')}</p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => save.mutate()} disabled={save.isPending}>
            {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {t('commonSave')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => testChannels.mutate()}
            disabled={testChannels.isPending}
            title={t('platformBackupsTestChannelsHint')}
          >
            {testChannels.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {t('platformBackupsTestChannels')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => issueToken.mutate()}
            disabled={issueToken.isPending}
          >
            {issueToken.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {t('platformBackupsIssueToken')}
          </Button>
        </div>

        {whitelistActive && (
          <Alert variant="warning">
            <ShieldAlert className="h-4 w-4" />
            <AlertDescription>
              {t('platformBackupsWhitelistWarning')}{' '}
              <code className="font-mono">docs/runbooks/09-backup-watchdog.md</code>.
            </AlertDescription>
          </Alert>
        )}
      </CardContent>

      <Dialog open={issuedToken !== null} onOpenChange={(v) => !v && setIssuedToken(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('platformBackupsTokenIssuedTitle')}</DialogTitle>
            <DialogDescription>{t('platformBackupsTokenIssuedHint')}</DialogDescription>
          </DialogHeader>
          {issuedToken && (
            <div className="space-y-3">
              <code className="block overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-muted px-3 py-2 font-mono text-xs">
                {issuedToken}
              </code>
              <div className="space-y-1.5">
                <Label className="text-xs text-muted-foreground">
                  {t('platformBackupsTokenCheckLabel')}
                </Label>
                <code className="block overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-muted px-3 py-2 font-mono text-xs">
                  {`curl -fsS -H "X-Backup-Health-Token: ${issuedToken}" https://<панель>/api/backups/health`}
                </code>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                // Тост рисовал «Токен скопирован» БЕЗУСЛОВНО — в том числе
                // когда токена ещё нет и копировать нечего.
                if (issuedToken) void copyWithToast(issuedToken);
              }}
            >
              {t('platformBackupsCopyToken')}
            </Button>
            <Button onClick={() => setIssuedToken(null)}>{t('platformBackupsDone')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

/**
 * Ретенция — справочно. Раньше эти пять чисел были склеены в предложение
 * внутри мелкой подписи карточки истории; править их из панели всё равно
 * нельзя (политика приходит с сервера), поэтому здесь они просто читаются.
 */
function RetentionCard() {
  const { data: policy } = useQuery({ queryKey: ['backup-policy'], queryFn: fetchBackupPolicy });

  const chips = policy
    ? [
        { label: t('platformBackupsKeepLast'), value: policy.keepLast },
        { label: t('platformBackupsKeepDaily'), value: policy.keepDaily },
        { label: t('platformBackupsKeepMonthly'), value: policy.keepMonthly },
        { label: t('platformBackupsKeepYearly'), value: policy.keepYearly },
        { label: t('platformBackupsKeepPredeploy'), value: policy.predeployKeepDays },
      ]
    : [];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Timer className="h-4 w-4 text-muted-foreground" />
          {t('platformBackupsRetentionTitle')}
        </CardTitle>
        <CardDescription>{t('platformBackupsRetentionHint')}</CardDescription>
      </CardHeader>
      <CardContent>
        {policy ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
            {chips.map((c) => (
              <div key={c.label} className="rounded-md border border-border/60 px-3 py-2">
                <div className="font-mono text-lg font-semibold tracking-tight">{c.value}</div>
                <div className="text-micro leading-tight text-muted-foreground">{c.label}</div>
              </div>
            ))}
          </div>
        ) : (
          <Skeleton className="h-16 w-full" />
        )}
        <p className="mt-3 text-xs text-muted-foreground">{t('platformBackupsPruneManual')}</p>
      </CardContent>
    </Card>
  );
}

function SettingsTab() {
  return (
    <div className="space-y-6">
      <SecretsChecklistCard />
      <OfflineCopyCard />
      <OwnerKeySection />
      <MonitoringSection />
      <RetentionCard />

      <HelpNote title={t('platformBackupsHowTitle')}>
        <ol>
          <li>
            <strong>{t('platformBackupsHowResticLead')}</strong> {t('platformBackupsHowResticText')}
          </li>
          <li>
            <strong>{t('platformBackupsHowOfflineLead')}</strong>{' '}
            {t('platformBackupsHowOfflineText')}
          </li>
          <li>{t('platformBackupsHowRetention')}</li>
        </ol>
        <p>{t('platformBackupsHowEncryption')}</p>
      </HelpNote>
    </div>
  );
}

export default function BackupsPage() {
  const { user } = useCurrentUser();
  /**
   * ROADMAP §6.20, инвариант 8 («скрытая кнопка = отвергнутый запрос») — тот
   * же дефект, что уже починен на `/settings`.
   *
   * Сервер закрыл `manage_servers` ВСЁ, что здесь меняет состояние: провижининг
   * и настройки бэкапа, запуск снимка, prune, restore, ключ владельца, каналы
   * алертов, токен здоровья; раскрытие секретов — ещё уже, `manage_settings`
   * (и то, и другое есть у владельца и администратора, и нет у оператора).
   * Гейт правильный, а UX — нет: оператор видел всю вкладку «Настройка», жал
   * «Сохранить» и получал 403.
   *
   * Читать остаётся всё: сводка, матрица, журналы и вердикт здоровья идут по
   * `view`. Прятать их было бы вторым дефектом в обратную сторону — оператор
   * дежурит именно по этим экранам.
   */
  const canManage = can(user, 'manage_servers');

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold">{t('platformBackupsTitle')}</h2>
        <p className="text-sm text-muted-foreground">
          {canManage ? t('platformBackupsSubtitleManage') : t('platformBackupsSubtitleView')}
        </p>
      </div>

      <RestoreFailureBanner canManage={canManage} />

      <Tabs defaultValue="state">
        <TabsList>
          <TabsTrigger value="state">{t('platformBackupsTabState')}</TabsTrigger>
          {canManage && (
            <TabsTrigger value="settings">{t('platformBackupsTabSettings')}</TabsTrigger>
          )}
        </TabsList>
        <TabsContent value="state" className="mt-6">
          <StateTab canManage={canManage} />
        </TabsContent>
        {canManage && (
          <TabsContent value="settings" className="mt-6">
            <SettingsTab />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
