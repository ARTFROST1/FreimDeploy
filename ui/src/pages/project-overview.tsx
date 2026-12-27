import { useParams, useNavigate, Link } from 'react-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Globe,
  GitBranch,
  Server,
  AlertCircle,
  Lock,
  Gauge,
  FolderUp,
  Layers,
  Plus,
  ExternalLink,
  Rocket,
  RotateCw,
  Copy,
  MoreHorizontal,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Badge,
  Card,
  Skeleton,
  Button,
  Switch,
  Label,
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  TooltipProvider,
  Alert,
  AlertTitle,
  AlertDescription,
} from '@fd/uikit';
import { toast } from 'sonner';
import { useMemo, useState } from 'react';

import { fetchProject, fetchCommits, updateProject, fetchGithubAppCoverage } from '@/api/projects';
import { fetchGithubStatus } from '@/api/settings';
import { fetchDeployments, triggerDeploy, rollback } from '@/api/deploys';
import { useRebuildDeploy } from '@/hooks/use-rebuild-deploy';
import {
  deployLatestAction,
  shouldRetryCommits,
  REBUILD_SAME_COMMIT_CONFIRM,
} from '@/lib/deploy-latest';
import { summarizeAutoDeploy, repoCoverage } from '@/lib/auto-deploy';
import { mutationErrorText } from '@/lib/mutation-error';
import { StatusBadge } from '@/components/status-badge';
import { CommitCard } from '@/components/commit-card';
import { ServiceCard } from '@/components/service-card';
import { ServiceOrderList } from '@/components/service-order-list';
import { useCurrentUser } from '@/hooks/use-current-user';
import { can } from '@/lib/permissions';
import { ProductionPreview } from '@/components/production-preview';
import { confirmAction } from '@/components/confirm-dialog';
import { copyWithToast } from '@/components/copy-to-clipboard';
import { AddServiceDialog } from '@/components/add-service-dialog';
import { TrafficCard } from '@/components/traffic-card';
import { DatabaseCard } from '@/components/database-card';
import { cn } from '@/lib/utils';
import { formatRelativeTime, formatDuration, shortSha, truncate } from '@/lib/format';
import {
  ProjectAddressLinks,
  ProjectPrimaryAddress,
  useProjectPrimaryDomain,
} from '@/components/project-addresses';
import { ru, t } from '@/i18n';

/** Mirrors MAX_SERVICES_PER_PROJECT in server/src/services/service-service.ts. */
const MAX_SERVICES_PER_PROJECT = 10;

/** Recent deploys shown in the «Последние деплои» card (spec §3.2). */
const RECENT_DEPLOYS_SHOWN = 5;

/** Label + value row inside the «Продакшн» card's info column. */
function InfoField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 space-y-1">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="min-w-0 text-sm text-foreground">{children}</div>
    </div>
  );
}

export default function ProjectOverviewPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user } = useCurrentUser();
  const [addServiceOpen, setAddServiceOpen] = useState(false);

  const {
    data: project,
    isLoading: projectLoading,
    error: projectError,
  } = useQuery({
    queryKey: ['project', id],
    queryFn: () => fetchProject(id!),
    enabled: !!id,
  });

  const {
    data: commits,
    isLoading: commitsLoading,
    error: commitsError,
  } = useQuery({
    queryKey: ['commits', id],
    queryFn: () => fetchCommits(id!),
    enabled: !!id,
    // A dead/expired GitHub token (or any 4xx) won't fix itself on retry — stop
    // hammering the endpoint and don't refetch it just because the tab regained
    // focus, so the error stays visible instead of flapping. Правило переехало
    // в `ui/src/lib/deploy-latest.ts`: с F-14 тот же ключ кэша читает шапка
    // проекта, а разные опции на одном ключе — заявка на расхождение.
    retry: shouldRetryCommits,
    refetchOnWindowFocus: false,
  });

  const { data: deploymentsData, isLoading: deploysLoading } = useQuery({
    queryKey: ['deployments', id],
    queryFn: () => fetchDeployments(id!, 1, 50),
    enabled: !!id,
  });

  /**
   * ROADMAP §3.25: тумблеру автодеплоя нужно знать, установлен ли GitHub App —
   * при установленном App пуш доставляет ЕГО единственный общий вебхук, и ни
   * секрет проекта, ни вебхук на репозитории не нужны. Ключ `['github-status']`
   * уже занят баннером токена (`github-token-banner.tsx`), так что это чтение
   * из общего кэша, а не новый запрос. Права: роут гейтится `view`, то есть
   * доступен всем ролям, которые вообще видят проект.
   */
  const { data: githubStatus } = useQuery({
    queryKey: ['github-status'],
    queryFn: fetchGithubStatus,
    retry: false,
  });

  /**
   * ROADMAP §3.35: покрывает ли установленный App ИМЕННО этот репозиторий.
   * Отдельный ленивый маршрут — ответ требует похода в GitHub, поэтому в
   * `GET /:id` его нет и спрашиваем только когда App вообще установлен.
   * Отказ маршрута (старый бэкенд, недоступный GitHub) оставляет `undefined`,
   * а `repoCoverage` превращает это в `unknown` — карточка скажет «выяснить не
   * удалось», а не «не покрывает».
   */
  const { data: coverageData } = useQuery({
    queryKey: ['github-app-coverage', id],
    queryFn: () => fetchGithubAppCoverage(id!),
    enabled: !!id && (githubStatus?.app?.installed ?? false),
    retry: false,
  });

  const { primary: primaryDomain } = useProjectPrimaryDomain(id!);

  const lastDeploy = deploymentsData?.items?.[0] ?? null;
  const recentDeploys = deploymentsData?.items?.slice(0, RECENT_DEPLOYS_SHOWN) ?? [];

  // Build a map: SHA → latest deploy info for commit history indicators
  const deployedShas = useMemo(() => {
    const map = new Map<string, { status: string; triggeredBy: string }>();
    if (!deploymentsData?.items) return map;
    for (const d of deploymentsData.items) {
      if (!map.has(d.commitSha)) {
        map.set(d.commitSha, { status: d.status, triggeredBy: d.triggeredBy });
      }
    }
    return map;
  }, [deploymentsData]);

  // Set of SHAs that had at least one successful deploy
  const successfulShas = useMemo(() => {
    const set = new Set<string>();
    if (!deploymentsData?.items) return set;
    for (const d of deploymentsData.items) {
      if (d.status === 'success') set.add(d.commitSha);
    }
    return set;
  }, [deploymentsData]);

  const deployMutation = useMutation({
    mutationFn: (sha: string) => triggerDeploy(id!, { sha }),
    // Страница именно этого деплоя, а не «последнего активного» (QA F-41).
    onSuccess: (deploymentId) => {
      toast.success(t('projectsOverviewDeployStarted'));
      queryClient.invalidateQueries({ queryKey: ['project', id] });
      queryClient.invalidateQueries({ queryKey: ['deployments', id] });
      queryClient.invalidateQueries({ queryKey: ['commits', id] });
      navigate(`/projects/${id}/deploys/${deploymentId ?? 'current'}`);
    },
    // Инвариант 12: отказы этого роута предметны — «уже идёт деплой» (409),
    // «коммит не найден», недоступный GitHub. Соседняя мутация «Деплой»
    // (deployLatestMutation) текст сервера показывала, эта — глушила, и один
    // и тот же отказ читался по-разному в зависимости от того, откуда нажали.
    onError: (err) => toast.error(mutationErrorText(err, t('projectsOverviewDeployFailed'))),
  });

  const rollbackMutation = useMutation({
    mutationFn: (sha: string) => rollback(id!, sha),
    onSuccess: (deploymentId) => {
      toast.success(t('projectsOverviewRollbackStarted'));
      queryClient.invalidateQueries({ queryKey: ['project', id] });
      queryClient.invalidateQueries({ queryKey: ['deployments', id] });
      queryClient.invalidateQueries({ queryKey: ['commits', id] });
      navigate(`/projects/${id}/deploys/${deploymentId ?? 'current'}`);
    },
    onError: (err) => toast.error(mutationErrorText(err, t('projectsOverviewRollbackFailed'))),
  });

  /**
   * QA F-5 / ROADMAP §3.24c: подтверждение — императивным `confirmAction`, а не
   * парой «состояние + смонтированный <ConfirmDialog>». Состояние здесь
   * держало не решение пользователя, а АРГУМЕНТ действия (какой sha
   * откатывать), и его приходилось гасить в обоих исходах мутации; теперь sha
   * живёт в замыкании обработчика.
   */
  const askRollback = async (sha: string) => {
    const confirmed = await confirmAction({
      title: t('projectsOverviewRollbackTitle'),
      description: ru.projectsOverviewRollbackDescription(shortSha(sha)),
      confirmText: t('projectsOverviewRollbackConfirm'),
    });
    if (!confirmed) return;
    rollbackMutation.mutate(sha);
  };

  /**
   * ROADMAP §3.25: тумблер пишется в базу СРАЗУ, без отдельной «Сохранить».
   * Здесь нет локального `useState`, засеянного ответом query, — именно эта
   * схема дала QA F-1 (тумблер показывал одно, `auto_deploy` в базе был
   * другим, а вебхук стреляет по базе). Показываем `project.autoDeploy` и
   * ничего больше; на время запроса тумблер выключен, после ответа
   * инвалидация приносит новое сохранённое значение.
   */
  const autoDeployMutation = useMutation({
    mutationFn: (next: boolean) => updateProject(id!, { autoDeploy: next }),
    onSuccess: (_data, next) => {
      toast.success(next ? t('projectsOverviewAutoDeployOn') : t('projectsOverviewAutoDeployOff'));
      queryClient.invalidateQueries({ queryKey: ['project', id] });
      queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
    onError: (err) => toast.error(mutationErrorText(err, t('projectsOverviewAutoDeployFailed'))),
  });

  // F-14: карточка «Продакшн» решает ровно то же, что кнопка в шапке
  // (project-layout.tsx), — той же функцией, а не второй копией правила.
  const latestAction = deployLatestAction(project?.currentSha, commits?.[0]?.sha);

  // «Пересобрать» в меню (…) — тот же переиспользуемый хук, что кнопка в
  // шапке (project-layout.tsx) и баннер устаревшего env (project-env.tsx);
  // никакой новой логики, просто ещё один вызов уже существующего действия.
  // Тексты диалога зависят от того, есть ли вообще свежий коммит.
  const { rebuild, isPending: isRebuilding } = useRebuildDeploy(
    id,
    project?.currentSha,
    latestAction === 'rebuild' ? REBUILD_SAME_COMMIT_CONFIRM : {},
  );

  const copyAddress = () => {
    if (!primaryDomain) return;
    void copyWithToast(`https://${primaryDomain}`);
  };

  // ── Skeleton state ──────────────────────────────────────────────
  if (projectLoading) {
    return (
      <div className="space-y-8">
        <Skeleton className="h-56 w-full rounded-lg" />
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-40 rounded-lg" />
          ))}
        </div>
        <Skeleton className="h-5 w-48" />
        <div className="space-y-2">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-16 w-full rounded-lg" />
          ))}
        </div>
      </div>
    );
  }

  if (projectError) {
    return (
      <Alert variant="destructive">
        <AlertCircle className="h-4 w-4" />
        <AlertTitle>{t('projectsLoadError')}</AlertTitle>
        <AlertDescription>{projectError.message}</AlertDescription>
      </Alert>
    );
  }

  if (!project) return null;

  const isGuest = project.server?.profile === 'guest';
  const isDeployingNow = project.status === 'deploying';

  // Описание строится по СОХРАНЁННОМУ `project.autoDeploy` (QA F-1), покрытие
  // App — по общему `github-status`; ручной путь (секрет + инструкция
  // Settings → Webhooks) остаётся в настройках проекта как фолбэк.
  const autoDeploy = summarizeAutoDeploy({
    autoDeploy: project.autoDeploy,
    branch: project.branch,
    repoUrl: project.repoUrl,
    hasWebhookSecret: project.hasWebhookSecret,
    appInstalled: githubStatus?.app?.installed ?? false,
    coverage: repoCoverage(coverageData),
  });

  return (
    <div className="space-y-8">
      {/* ── Infra strip — server, mode, isolation/limits (or docroot for guests) */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
        {project.server && (
          <span className="flex items-center gap-1.5">
            <Server className="h-3.5 w-3.5" />
            {project.server.name}
            <Badge
              variant="outline"
              className={cn(
                'border-0 px-1.5 py-0 font-normal',
                isGuest
                  ? // Информационный бейдж, общая идиома панели — см.
                    // `PredeployBadge` в `ui/src/pages/backups.tsx`.
                    'bg-sky-500/15 text-sky-700 dark:text-sky-400'
                  : 'bg-muted text-muted-foreground',
              )}
            >
              {project.server.profile}
            </Badge>
          </span>
        )}
        {isGuest && project.deployTarget && (
          <span className="flex items-center gap-1 font-mono">
            <FolderUp className="h-3.5 w-3.5" />
            {project.deployTarget}
          </span>
        )}
        {!isGuest && project.unixUser && (
          <span className="flex items-center gap-1" title={t('projectsOverviewUnixUserHint')}>
            <Lock className="h-3.5 w-3.5" />
            {project.unixUser}
          </span>
        )}
        {!isGuest && (project.memMax || project.cpuQuota) && (
          <span className="flex items-center gap-1">
            <Gauge className="h-3.5 w-3.5" />
            {[project.memMax, project.cpuQuota].filter(Boolean).join(' · ')}
          </span>
        )}
      </div>

      {/* ── Production card (Vercel-паттерн, §3.2) ──────────────────── */}
      <Card className="p-4 sm:p-6">
        <div className="flex flex-col gap-6 md:flex-row">
          <ProductionPreview
            name={project.name}
            projectId={project.id}
            domain={primaryDomain}
            className="md:w-80"
          />

          <div className="flex min-w-0 flex-1 flex-col justify-between gap-6">
            <div className="grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
              <InfoField label={t('projectsOverviewFieldDeploy')}>
                {deploysLoading ? (
                  <Skeleton className="h-4 w-32" />
                ) : lastDeploy ? (
                  <Link
                    to={`/projects/${id}/deploys/${lastDeploy.id}`}
                    className="font-mono text-xs text-foreground hover:underline"
                  >
                    #{lastDeploy.id.slice(0, 8)} · {shortSha(lastDeploy.commitSha)}
                  </Link>
                ) : (
                  <span className="text-sm text-muted-foreground">{t('projectsNoDeploysYet')}</span>
                )}
              </InfoField>

              {/* Minor 7 (финальное ревью поставки 1): раньше здесь стоял
                  тот же `ProjectAddressLinks` (все адреса пиллами), что и в
                  карточке «Домены и HTTPS» ниже — один и тот же список
                  дублировался на одном экране. Компактный «главный домен +
                  N» (тот же, что в шапке проекта, `project-layout.tsx`) —
                  здесь как краткая сводка, полный список остаётся только в
                  карточке «Домены и HTTPS». */}
              <InfoField label={t('projectsOverviewFieldDomains')}>
                <ProjectPrimaryAddress projectId={id!} />
              </InfoField>

              <InfoField label={t('projectsOverviewFieldStatus')}>
                <div className="flex flex-wrap items-center gap-2">
                  <StatusBadge status={project.status} />
                  <span className="text-xs text-muted-foreground">
                    {ru.projectsOverviewCreatedAt(formatRelativeTime(project.createdAt))}
                  </span>
                </div>
              </InfoField>

              <InfoField label={t('projectsOverviewFieldSource')}>
                <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                  <GitBranch className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{project.branch}</span>
                  {project.currentSha && (
                    <span className="font-mono text-xs text-muted-foreground">
                      {shortSha(project.currentSha)}
                    </span>
                  )}
                </span>
              </InfoField>

              {/* ROADMAP §3.25: тумблер автодеплоя живёт здесь, среди живого
                  состояния проекта, а не в настройках — им пользуются
                  постоянно, а не настраивают один раз. Пишется сразу, без
                  отдельной «Сохранить»: показанное = сохранённое (QA F-1). */}
              <div className="sm:col-span-2">
                <InfoField label={t('projectsOverviewFieldAutoDeploy')}>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                    <Switch
                      id="project-auto-deploy"
                      checked={project.autoDeploy}
                      onCheckedChange={(next) => autoDeployMutation.mutate(next)}
                      disabled={autoDeployMutation.isPending}
                      aria-label={t('projectsAutoDeployLabel')}
                    />
                    <Label htmlFor="project-auto-deploy" className="text-sm">
                      {t('projectsOverviewAutoDeploySwitch')}
                    </Label>
                    <span
                      className={cn(
                        'text-xs',
                        autoDeploy.warn ? 'text-status-warning' : 'text-muted-foreground',
                      )}
                    >
                      {autoDeploy.description}
                    </span>
                  </div>
                  {autoDeploy.hint && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {autoDeploy.hint}
                      {autoDeploy.transport === 'none' && (
                        <>
                          {' '}
                          <Link
                            to={`/projects/${id}/settings`}
                            className="text-primary hover:underline"
                          >
                            {t('projectsOpenSettings')}
                          </Link>
                        </>
                      )}
                    </p>
                  )}
                </InfoField>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {primaryDomain ? (
                <Button asChild className="gap-1.5">
                  <a href={`https://${primaryDomain}`} target="_blank" rel="noopener noreferrer">
                    <ExternalLink className="h-4 w-4" />
                    {t('projectsOpenSite')}
                  </a>
                </Button>
              ) : (
                <TooltipProvider delayDuration={200}>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      {/* disabled-кнопка не генерирует pointer-события — Radix-триггер
                          вешаем на span-обёртку, канонический приём (I2, финальное
                          ревью поставки 3) */}
                      <span tabIndex={0} className="inline-flex">
                        <Button variant="outline" disabled className="gap-1.5">
                          <ExternalLink className="h-4 w-4" />
                          {t('projectsOpenSite')}
                        </Button>
                      </span>
                    </TooltipTrigger>
                    <TooltipContent side="right">{t('projectsOverviewNoDomain')}</TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              )}

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="icon"
                    aria-label={t('projectsOverviewMoreActions')}
                  >
                    <MoreHorizontal className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    onClick={rebuild}
                    disabled={isRebuilding || isDeployingNow || !project.currentSha}
                    className="gap-2"
                  >
                    <RotateCw className="h-4 w-4" />
                    {t('projectsRebuild')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={copyAddress}
                    disabled={!primaryDomain}
                    className="gap-2"
                  >
                    <Copy className="h-4 w-4" />
                    {t('projectsOverviewCopyAddress')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
        </div>
      </Card>

      {/* ── Services / recent deploys / domains / analytics grid ────── */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Сервисы */}
        <Card className="p-4">
          <div className="mb-4 flex items-center justify-between gap-3">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Layers className="h-4 w-4" />
              {t('projectsOverviewServicesTitle')}
            </h2>
            {project.services.length >= MAX_SERVICES_PER_PROJECT ? (
              <TooltipProvider delayDuration={200}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    {/* disabled-кнопка не генерирует pointer-события — Radix-триггер
                        вешаем на span-обёртку, канонический приём (I2, финальное
                        ревью поставки 3) */}
                    <span tabIndex={0} className="inline-flex">
                      <Button variant="outline" size="sm" disabled>
                        <Plus className="h-4 w-4" />
                        {t('projectsOverviewAddService')}
                      </Button>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="left">
                    {ru.projectsOverviewServiceLimit(MAX_SERVICES_PER_PROJECT)}
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            ) : (
              <Button variant="outline" size="sm" onClick={() => setAddServiceOpen(true)}>
                <Plus className="h-4 w-4" />
                {t('projectsOverviewAddService')}
              </Button>
            )}
          </div>
          {project.services.length === 0 ? (
            /* Канонический вид пустого состояния панели — тот же блок, что в
               `project-deploys.tsx` и `EmptyRow` на `backups.tsx`. */
            <div className="flex flex-col items-center gap-3 py-8 text-center text-muted-foreground">
              <Layers className="h-10 w-10 opacity-20" />
              <div>
                <p className="font-medium">{t('projectsOverviewNoServices')}</p>
                <p className="mt-1 text-xs">{t('projectsOverviewNoServicesHint')}</p>
              </div>
            </div>
          ) : project.services.length === 1 ? (
            <ServiceCard projectId={project.id} service={project.services[0]!} compact />
          ) : (
            /* ROADMAP §9.6: порядок сервисов переставляется руками — от него
               зависит, кто PRIMARY, то есть кому достаётся платформенный
               адрес. Надпись рядом с ручкой называет цену: файл со
               `services[]` авторитетен и перетрёт перестановку на следующем
               деплое. */
            <ServiceOrderList
              projectId={project.id}
              services={project.services}
              canReorder={can(user, 'manage_projects')}
            />
          )}
        </Card>

        {/* Последние деплои */}
        <Card className="p-4">
          <h2 className="mb-4 flex items-center gap-2 text-sm font-semibold text-foreground">
            <Rocket className="h-4 w-4" />
            {t('projectsOverviewRecentDeploys')}
          </h2>
          {deploysLoading ? (
            <div className="space-y-2">
              {Array.from({ length: 3 }).map((_, i) => (
                <Skeleton key={i} className="h-10 w-full rounded-md" />
              ))}
            </div>
          ) : recentDeploys.length === 0 ? (
            <div className="flex flex-col items-center gap-3 py-8 text-center text-muted-foreground">
              <Rocket className="h-10 w-10 opacity-20" />
              <div>
                <p className="font-medium">{t('projectsNoDeploysYet')}</p>
                <p className="mt-1 text-xs">{t('projectsOverviewNoDeploysHint')}</p>
              </div>
            </div>
          ) : (
            <div className="space-y-1">
              {recentDeploys.map((deploy) => (
                <Link
                  key={deploy.id}
                  to={`/projects/${id}/deploys/${deploy.id}`}
                  className="flex items-center gap-3 rounded-md px-2 py-1.5 -mx-2 transition-colors hover:bg-muted/50"
                >
                  <StatusBadge status={deploy.status} />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
                    {shortSha(deploy.commitSha)}
                    {deploy.commitMsg ? ` · ${truncate(deploy.commitMsg, 32)}` : ''}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {deploy.startedAt ? formatRelativeTime(deploy.startedAt) : '—'}
                    {deploy.durationMs != null && ` (${formatDuration(deploy.durationMs)})`}
                  </span>
                </Link>
              ))}
            </div>
          )}
        </Card>

        {/* Домены и HTTPS */}
        <Card className="p-4">
          <h2 className="mb-4 flex items-center gap-2 text-sm font-semibold text-foreground">
            <Globe className="h-4 w-4" />
            {t('projectsOverviewDomainsTitle')}
          </h2>
          <div className="space-y-3">
            <ProjectAddressLinks projectId={id!} />
            <Link
              to={`/projects/${id}/domain`}
              className="inline-block text-xs text-primary hover:underline"
            >
              {t('projectsOverviewManageDomains')}
            </Link>
          </div>
        </Card>

        {/* Трафик, 7 дней (task П5, ROADMAP §3.5) */}
        <TrafficCard projectId={id!} />

        {/* База данных (задача П6, «БД как сервис») */}
        <DatabaseCard projectId={id!} projectName={project.name} />
      </div>

      {/* ── Commits ──────────────────────────────────────────────── */}
      <section>
        <h2 className="mb-4 flex items-center gap-2 text-base font-semibold text-foreground">
          <GitBranch className="h-4 w-4" />
          {t('projectsOverviewCommitsTitle')}
          <span className="text-sm font-normal text-muted-foreground">({project.branch})</span>
        </h2>

        {commitsError ? (
          <Alert variant="warning">
            <AlertCircle className="h-4 w-4" />
            <AlertTitle>{t('projectsOverviewCommitsError')}</AlertTitle>
            <AlertDescription className="space-y-2">
              <p>{commitsError.message}</p>
              {(commitsError as Error & { code?: string }).code === 'GITHUB_AUTH' && (
                <Button asChild variant="outline" size="sm">
                  <Link to="/settings">{t('projectsOpenSettings')}</Link>
                </Button>
              )}
            </AlertDescription>
          </Alert>
        ) : commitsLoading ? (
          <div className="space-y-2">
            {Array.from({ length: 5 }).map((_, i) => (
              <Skeleton key={i} className="h-16 w-full rounded-lg" />
            ))}
          </div>
        ) : commits && commits.length > 0 ? (
          <div className="space-y-2">
            {commits.slice(0, 15).map((commit) => {
              const deployInfo = deployedShas.get(commit.sha);
              const isCurrent = project.currentSha === commit.sha;
              return (
                <CommitCard
                  key={commit.sha}
                  commit={commit}
                  isCurrent={isCurrent}
                  isDeploying={deployMutation.isPending || rollbackMutation.isPending}
                  onDeploy={(sha) => deployMutation.mutate(sha)}
                  deployStatus={deployInfo?.status}
                  hasSuccessfulDeploy={!isCurrent && successfulShas.has(commit.sha)}
                  onRollback={(sha) => void askRollback(sha)}
                />
              );
            })}
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-border py-10 text-center">
            <GitBranch className="h-8 w-8 text-muted-foreground/30 mb-2" />
            <p className="font-medium text-foreground">{t('projectsOverviewNoCommits')}</p>
            <p className="mt-1 text-sm text-muted-foreground max-w-sm">
              {t('projectsOverviewNoCommitsHint')}
            </p>
          </div>
        )}
      </section>

      {/* ── Add service dialog ───────────────────────────────────── */}
      <AddServiceDialog
        projectId={project.id}
        open={addServiceOpen}
        onOpenChange={setAddServiceOpen}
      />
    </div>
  );
}
