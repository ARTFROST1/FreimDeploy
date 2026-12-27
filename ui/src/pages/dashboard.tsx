import type { MouseEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { useQuery, useQueries } from '@tanstack/react-query';
import {
  CircleCheck,
  FolderGit2,
  Plus,
  Rocket,
  AlertCircle,
  Cpu,
  MemoryStick,
  HardDrive,
  Server,
  Github,
  Loader2,
} from 'lucide-react';

import type { Project, Deployment } from '@fd/shared';
import { fetchProjects } from '@/api/projects';
import { fetchServers } from '@/api/servers';
import { fetchDeployments } from '@/api/deploys';
import { fetchGithubAppStatus } from '@/api/github-app';
import { useSystemMetrics } from '@/hooks/use-system-metrics';
import { useCurrentUser } from '@/hooks/use-current-user';
import { useDeployStatus } from '@/hooks/use-deploy-status';
import { useTriggerDeploy } from '@/hooks/use-trigger-deploy';
import { can } from '@/lib/permissions';
import { MetricCard } from '@/components/metric-card';
import { ProjectRow } from '@/components/project-row';
import { SiteFavicon } from '@/components/site-favicon';
import { StatusBadge } from '@/components/status-badge';
import { Button, Card, Skeleton, Alert, AlertTitle, AlertDescription } from '@fd/uikit';
import { POLLING_INTERVALS } from '@/lib/constants';
import { ru, t } from '@/i18n';
import { formatRelativeTime, formatDuration, shortSha } from '@/lib/format';
import {
  dailyDeployCounts,
  deploySuccessRate,
  activeProjectsCount,
  summarizeServers,
} from '@/lib/dashboard-stats';

/* ─── Skeleton states ──────────────────────────────────────────────── */

function ProjectsSkeleton() {
  return (
    <div className="space-y-2">
      {Array.from({ length: 3 }).map((_, i) => (
        <Skeleton key={i} className="h-[60px] rounded-lg" />
      ))}
    </div>
  );
}

function DeploysSkeleton() {
  return (
    <div className="space-y-2">
      {Array.from({ length: 5 }).map((_, i) => (
        <Skeleton key={i} className="h-10 rounded-md" />
      ))}
    </div>
  );
}

/* ─── Recent Deploys Table ─────────────────────────────────────────── */

interface RecentDeploy extends Deployment {
  projectName: string;
  projectId: string;
}

function RecentDeploysTable({ deploys }: { deploys: RecentDeploy[] }) {
  const navigate = useNavigate();

  if (deploys.length === 0) {
    // Канонический вид пустого состояния панели: приглушённая иконка 10×10,
    // жирная строка «чего нет» и мелкая подсказка «как это исправить». Тот же
    // блок — в `project-deploys.tsx` и в `EmptyRow` на `backups.tsx`. Голая
    // строка «Нет деплоев» стояла тут в двух сантиметрах от эталонного блока
    // «Нет проектов» ниже по этой же странице.
    return (
      <Card className="flex flex-col items-center gap-3 py-10 text-center text-muted-foreground">
        <Rocket className="h-10 w-10 opacity-20" />
        <div>
          <p className="font-medium text-foreground">{t('platformDashboardEmptyDeploys')}</p>
          <p className="mt-1 text-xs">{t('platformDashboardEmptyDeploysHint')}</p>
        </div>
      </Card>
    );
  }

  // `overflow-x-auto` вместо `overflow-hidden`: карточке нужно было подрезать
  // скруглённые углы, но заодно она обрезала и саму таблицу — на узком экране
  // правые колонки не просто не влезали, их нельзя было достать.
  // `overflow-x-auto` подрезает углы ровно так же. У таблиц на примитиве
  // `<Table>` обёртка со скроллом своя, здесь сырой `<table>`.
  return (
    <Card className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-left text-muted-foreground">
            <th className="px-4 py-2 font-medium">{t('platformDashboardColProject')}</th>
            <th className="px-4 py-2 font-medium">{t('platformDashboardColCommit')}</th>
            <th className="px-4 py-2 font-medium">{t('platformDashboardColStatus')}</th>
            <th className="hidden px-4 py-2 font-medium sm:table-cell">
              {t('platformDashboardColTime')}
            </th>
            <th className="hidden px-4 py-2 font-medium sm:table-cell">
              {t('platformDashboardColDuration')}
            </th>
          </tr>
        </thead>
        <tbody>
          {deploys.map((d) => (
            <tr
              key={d.id}
              className="border-b border-border last:border-0 cursor-pointer hover:bg-muted/50 transition-colors"
              onClick={() => navigate(`/projects/${d.projectId}/deploys/${d.id}`)}
            >
              <td className="px-4 py-2 font-medium">{d.projectName}</td>
              <td className="px-4 py-2">
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
                  {shortSha(d.commitSha)}
                </code>
              </td>
              <td className="px-4 py-2">
                <StatusBadge status={d.status} />
              </td>
              <td className="hidden px-4 py-2 text-muted-foreground sm:table-cell">
                {d.createdAt ? formatRelativeTime(d.createdAt) : '—'}
              </td>
              <td className="hidden px-4 py-2 text-muted-foreground sm:table-cell">
                {d.durationMs ? formatDuration(d.durationMs) : '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

/* ─── Projects Table ───────────────────────────────────────────────── */

function ProjectsTable({ projects }: { projects: Project[] }) {
  return (
    <Card className="overflow-hidden">
      <table className="w-full text-sm">
        <tbody>
          {projects.map((p) => (
            <ProjectRow key={p.id} project={p} />
          ))}
        </tbody>
      </table>
    </Card>
  );
}

/**
 * Карточка проекта ниже `md` (волна perf-mobile, задача 7): `ProjectsTable`
 * выше — сырой `<table>` без `table-layout: fixed`, и статус-бэйдж со
 * стрелкой деплоя на 375px не помещались после имени/домена — карточка
 * (overflow-hidden, не overflow-x-auto) молча ОБРЕЗАЛА их, без скролла и без
 * возможности достать. Живой прогон 07.09.2026 поймал это на 375×667.
 *
 * Не переиспользует `ProjectRow` (тот рисует `<tr>`/`<td>`, а не карточку) —
 * дублирует его данные и клик-действия (переход на проект, открыть домен,
 * задеплоить последний) через те же хуки, чтобы за строкой и карточкой
 * стояла одна и та же логика, а не молчаливое расхождение. Клавиатурный
 * переход на карточку (Enter/Space с фокуса) при этом НЕ реализован —
 * известный долг, см. ROADMAP §8.19 п.15.
 *
 * Ревью задачи 7 (07.09.2026): первая версия карточки потеряла ссылку на
 * домен (превратила её в обычный текст — тап вёл на страницу проекта, а не
 * на сайт, возврат дефекта Minor 8 финального ревью из `project-row.tsx`) и
 * `updatedAt`. Последнее — не косметика: в таблице поле скрыто `sm:table-
 * cell` (видно с 640px), а карточка рендерится на ВСЕХ ширинах < `md`
 * (768px) — без него диапазон 640-767px терял поле, которое раньше видел.
 * Домен — та же ссылка `target="_blank"` + свой `stopPropagation`, что у
 * `ProjectRow`: без него тап по домену открывал бы сайт И одновременно уводил
 * на страницу проекта (Card целиком кликабельна).
 */
function ProjectCard({ project }: { project: Project }) {
  const navigate = useNavigate();
  const { status } = useDeployStatus(project.id);
  const deployMutation = useTriggerDeploy();

  function handleDeployClick(e: MouseEvent) {
    e.stopPropagation();
    deployMutation.mutate(project.id);
  }

  // См. `handleDomainClick` в `project-row.tsx` (Minor 8, финальное ревью): ссылка
  // на сайт лежит внутри кликабельной карточки, и без остановки всплытия тап
  // по ней открывал бы сайт в новой вкладке И уводил бы на страницу проекта
  // в этой же — оба действия сразу.
  function handleDomainClick(e: MouseEvent) {
    e.stopPropagation();
  }

  return (
    <Card
      className="flex cursor-pointer items-center gap-3 p-3 transition-colors hover:bg-muted/50"
      onClick={() => navigate(`/projects/${project.id}`)}
    >
      <SiteFavicon name={project.name} projectId={project.id} size={20} />
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{project.name}</p>
        <div className="flex flex-wrap items-center gap-x-1.5 font-mono text-micro text-muted-foreground">
          {project.domain ? (
            <a
              href={`https://${project.domain}`}
              target="_blank"
              rel="noopener noreferrer"
              onClick={handleDomainClick}
              className="max-w-full truncate hover:text-foreground hover:underline"
            >
              {project.domain}
            </a>
          ) : (
            <span>{project.port ? `:${project.port}` : '—'}</span>
          )}
          {project.currentSha && <span>· {shortSha(project.currentSha)}</span>}
          <span>· {formatRelativeTime(project.updatedAt)}</span>
        </div>
      </div>
      <StatusBadge status={status} />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="shrink-0"
        disabled={deployMutation.isPending}
        onClick={handleDeployClick}
        aria-label={ru.componentsProjectRowDeployAria(project.name)}
      >
        {deployMutation.isPending ? (
          <Loader2 className="size-4 animate-spin" />
        ) : (
          <Rocket className="size-4" />
        )}
      </Button>
    </Card>
  );
}

/* ─── System metrics row (I8, final review) ────────────────────────── */

function formatMBtoGB(mb: number): string {
  return (mb / 1024).toFixed(1);
}

function formatGB(gb: number): string {
  return gb.toFixed(1);
}

function SystemMetricsSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
      {Array.from({ length: 3 }).map((_, i) => (
        <Skeleton key={i} className="h-[68px] rounded-lg" />
      ))}
    </div>
  );
}

interface SystemMetricItem {
  icon: typeof Cpu;
  label: string;
  value: string;
  percent: number;
}

/**
 * Компактная строка CPU/RAM/Disk (I8, финальное ревью): `useSystemMetrics`
 * висел мёртвым хуком после волны — ряд был удалён с Обзора целиком, а
 * ROADMAP §3.11 ошибочно утверждал, что эквивалент остался на `/settings`
 * (там нет ни CPU, ни RAM, ни диска). Данные и подписи — как в
 * дореформенном ряду (`formatMBtoGB`/`formatGB`), оформление — компактная
 * строка токенов волны вместо отдельных `MetricCard`, mono для цифр.
 */
function SystemMetricsRow({
  metrics,
}: {
  metrics: NonNullable<ReturnType<typeof useSystemMetrics>['metrics']>;
}) {
  const items: SystemMetricItem[] = [
    {
      icon: Cpu,
      label: t('platformDashboardMetricCpu'),
      value: `${metrics.cpu.usage.toFixed(1)}%`,
      percent: metrics.cpu.usage,
    },
    {
      icon: MemoryStick,
      label: t('platformDashboardMetricRam'),
      value: ru.platformDashboardMetricPair(
        formatMBtoGB(metrics.memory.used),
        formatMBtoGB(metrics.memory.total),
      ),
      percent: metrics.memory.percentage,
    },
    {
      icon: HardDrive,
      label: t('platformDashboardMetricDisk'),
      value: ru.platformDashboardMetricPair(
        formatGB(metrics.disk.used),
        formatGB(metrics.disk.total),
      ),
      percent: metrics.disk.percentage,
    },
  ];

  return (
    <Card className="grid grid-cols-1 divide-y divide-border sm:grid-cols-3 sm:divide-x sm:divide-y-0">
      {items.map((item) => {
        const pct = Math.min(100, Math.max(0, item.percent));
        return (
          <div key={item.label} className="flex items-center gap-3 p-4">
            <item.icon className="size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">{item.label}</span>
                <span className="font-mono text-xs text-muted-foreground">{pct.toFixed(0)}%</span>
              </div>
              <p className="mt-0.5 truncate font-mono text-sm font-medium text-foreground">
                {item.value}
              </p>
              <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-secondary">
                <div
                  className="h-full rounded-full bg-(--color-chart-1)"
                  style={{ width: `${pct}%` }}
                />
              </div>
            </div>
          </div>
        );
      })}
    </Card>
  );
}

/* ─── Dashboard Page ───────────────────────────────────────────────── */

export default function DashboardPage() {
  const { metrics: systemMetrics, isLoading: systemMetricsLoading } = useSystemMetrics();
  const { user } = useCurrentUser();
  const { data: githubAppStatus } = useQuery({
    queryKey: ['github-app-status'],
    queryFn: fetchGithubAppStatus,
  });

  const {
    data: projects,
    isLoading: projectsLoading,
    error: projectsError,
  } = useQuery({
    queryKey: ['projects'],
    queryFn: fetchProjects,
    refetchInterval: POLLING_INTERVALS.projects,
  });

  // Fetch recent deploys per project (top 5 each), then merge. This is the
  // only deploy data the page has without new endpoints — the "7 days" tile
  // and success-rate tile below are aggregates over exactly this set, so a
  // project with more than 5 deploys in the window is undercounted (accepted
  // trade-off, see task-3-brief.md: no new API calls).
  // ROADMAP §3.11: тайл «Серверы». Тот же ключ кэша, что у палитры команд и
  // мастера создания проекта, — нового эндпоинта не заводим.
  const { data: servers, isLoading: serversLoading } = useQuery({
    queryKey: ['servers'],
    queryFn: fetchServers,
  });

  const deployQueries = useQueries({
    queries: (projects ?? []).map((p: Project) => ({
      queryKey: ['deployments', p.id, 1, 5],
      queryFn: () => fetchDeployments(p.id, 1, 5),
      enabled: !!projects,
    })),
  });

  const allRecentDeploys: RecentDeploy[] = (projects ?? []).flatMap((p: Project, idx: number) => {
    const data = deployQueries[idx]?.data;
    if (!data) return [];
    return data.items.map((d) => ({ ...d, projectName: p.name, projectId: p.id }));
  });

  const recentDeploys = [...allRecentDeploys]
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, 5);

  const deploysLoading = projectsLoading || deployQueries.some((q) => q.isLoading);

  const dailyDeploys = dailyDeployCounts(allRecentDeploys);
  const deploysThisWeek = dailyDeploys.reduce((sum, d) => sum + d.count, 0);
  const successRate = deploySuccessRate(allRecentDeploys);
  const { active: activeCount, total: totalCount } = activeProjectsCount(projects ?? []);
  const fleet = summarizeServers(servers ?? []);

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">{t('platformDashboardTitle')}</h1>
        <Button asChild>
          <Link to="/projects/new">
            <Plus className="h-4 w-4" />
            {t('platformDashboardNewProject')}
          </Link>
        </Button>
      </div>

      {/* Баннер онбординга GitHub (спека §5): только когда владелец нажал
          «Позже» — редиректов на /welcome/github больше нет, но забыть про
          подключение легко, а без него панель не видит репозитории. Только
          для manage_settings — остальным нечего делать на этом экране.

          `!installed` — находка живого прогона 07.09.2026: состояние
          «отложено» переживает УСТАНОВКУ приложения (её подтверждает вебхук
          `installation.created`, а не колбэк), и баннер писал «GitHub не
          подключён» на панели, у которой App стоит и видит 74 репозитория.
          Состояние лечится само (welcome-github.tsx, webhooks.ts), но текст
          на экране не имеет права врать даже те доли секунды, пока лечение
          не доехало: установка — объективный признак подключённости. */}
      {githubAppStatus?.onboarding === 'dismissed' &&
        !githubAppStatus.installed &&
        can(user, 'manage_settings') && (
          <Alert>
            <Github className="h-4 w-4" />
            <AlertTitle>{t('onboardingBannerTitle')}</AlertTitle>
            <AlertDescription className="space-y-2">
              <p>{t('onboardingBannerLead')}</p>
              <Button asChild variant="outline" size="sm">
                <Link to="/welcome/github">{t('onboardingBannerAction')}</Link>
              </Button>
            </AlertDescription>
          </Alert>
        )}

      {/* Metrics.
          Minor 13 (финальное ревью поставки 1): раньше весь ряд из трёх
          тайлов прятался за одним `deploysLoading` — «Проекты активны»
          зависит только от `projectsLoading` (один запрос `['projects']`),
          но ждал самого медленного из N параллельных `['deployments', id, …]`
          наравне с деплой-тайлами. Каждый тайл теперь скелетится по своему
          собственному источнику. */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {deploysLoading ? (
          <Skeleton className="h-[76px] rounded-lg" />
        ) : (
          <MetricCard
            icon={Rocket}
            label={t('platformDashboardTileDeploys')}
            value={String(deploysThisWeek)}
            sparkline={dailyDeploys.map((d) => d.count)}
          />
        )}
        {deploysLoading ? (
          <Skeleton className="h-[76px] rounded-lg" />
        ) : (
          // Minor 14: то же окно данных, что у соседнего тайла (top-5
          // деплоев на проект за всё время выборки, а не строго 7 дней) —
          // подпись явно привязывает окно, чтобы два соседних тайла не
          // читались как разные периоды.
          <MetricCard
            icon={CircleCheck}
            label={t('platformDashboardTileSuccess')}
            value={successRate === null ? '—' : `${Math.round(successRate * 100)}%`}
          />
        )}
        {/* I6 (final review): was "Сервисы онлайн" — `activeProjectsCount`
            counts PROJECTS with status `active` (`Project` has no
            `services` field on this page's list endpoint at all), so the
            old label lied about what the number meant. Same honest data,
            honest label. */}
        {projectsLoading ? (
          <Skeleton className="h-[76px] rounded-lg" />
        ) : (
          <MetricCard
            icon={FolderGit2}
            label={t('platformDashboardTileProjects')}
            value={ru.platformDashboardOfTotal(activeCount, totalCount)}
          />
        )}
        {/* ROADMAP §3.11: четвёртый тайл. Обзор до него говорил только про
            деплои, проекты и железо СВОЕГО хоста (строка CPU/RAM/Disk ниже —
            это машина control plane), а платформа управляет парком чужих
            серверов: упавший клиентский сервер проявлялся упавшими деплоями,
            задним числом. Значение — в форме соседнего «Проекты активны»
            («2 из 3»), а подпись несёт провенанс: `servers.status` пишет
            только ручная кнопка «Проверить», фонового опроса в платформе нет,
            и число без возраста проверки было бы утверждением о настоящем,
            за которым стоит старый снимок. */}
        {serversLoading ? (
          <Skeleton className="h-[76px] rounded-lg" />
        ) : (
          <MetricCard
            icon={Server}
            label={t('platformDashboardTileServers')}
            value={fleet.value}
            hint={
              <span className={fleet.warn ? 'text-status-warning' : undefined}>{fleet.hint}</span>
            }
          />
        )}
      </div>

      {/* System metrics (I8, final review): live host CPU/RAM/Disk — the
          row `useSystemMetrics` used to feed before the wave dropped it from
          the page entirely, leaving the hook dead code and ROADMAP §3.11
          claiming a `/settings` equivalent that doesn't exist. */}
      {systemMetricsLoading || !systemMetrics ? (
        <SystemMetricsSkeleton />
      ) : (
        <SystemMetricsRow metrics={systemMetrics} />
      )}

      {/* Projects */}
      <section className="space-y-4">
        <h2 className="text-lg font-semibold">{t('platformDashboardProjects')}</h2>
        {projectsError ? (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertTitle>{t('platformDashboardLoadError')}</AlertTitle>
            <AlertDescription>{projectsError.message}</AlertDescription>
          </Alert>
        ) : projectsLoading ? (
          <ProjectsSkeleton />
        ) : projects && projects.length > 0 ? (
          <>
            {/* `ProjectsTable` — сырой `<table>` в `<Card
                className="overflow-hidden">`: статус-бэйдж и кнопка деплоя
                на 375px обрезались молча (overflow-hidden, без скролла).
                Ниже md — те же проекты карточками `ProjectCard`, таблица
                остаётся прежней для md и выше. */}
            <div className="hidden md:block">
              <ProjectsTable projects={projects} />
            </div>
            <div className="space-y-2 md:hidden">
              {projects.map((p) => (
                <ProjectCard key={p.id} project={p} />
              ))}
            </div>
          </>
        ) : (
          <Card className="flex flex-col items-center gap-3 py-10 text-center text-muted-foreground">
            <FolderGit2 className="h-10 w-10 opacity-20" />
            <div>
              <p className="font-medium text-foreground">{t('platformDashboardEmptyProjects')}</p>
              <p className="mt-1 text-xs">{t('platformDashboardEmptyProjectsHint')}</p>
            </div>
            <Button asChild size="sm">
              <Link to="/projects/new">
                <Plus className="h-4 w-4" />
                {t('platformDashboardNewProject')}
              </Link>
            </Button>
          </Card>
        )}
      </section>

      {/* Recent Deploys */}
      <section className="space-y-4">
        <h2 className="text-lg font-semibold">{t('platformDashboardRecentDeploys')}</h2>
        {deploysLoading ? <DeploysSkeleton /> : <RecentDeploysTable deploys={recentDeploys} />}
      </section>
    </div>
  );
}
