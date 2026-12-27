import { Outlet, NavLink, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Rocket, Loader2, RotateCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchProject, fetchCommits } from '@/api/projects';
import { useTriggerDeploy } from '@/hooks/use-trigger-deploy';
import { useRebuildDeploy } from '@/hooks/use-rebuild-deploy';
import {
  deployLatestAction,
  shouldRetryCommits,
  REBUILD_SAME_COMMIT_CONFIRM,
} from '@/lib/deploy-latest';
import { Button, Separator } from '@fd/uikit';
import { ProjectPrimaryAddress } from '@/components/project-addresses';
import { SiteFavicon } from '@/components/site-favicon';
import { t } from '@/i18n';

const TABS = [
  { label: t('componentsProjectTabOverview'), path: '' },
  { label: t('componentsProjectTabDeploys'), path: '/deploys' },
  { label: t('componentsProjectTabEnv'), path: '/env' },
  { label: t('componentsProjectTabLogs'), path: '/logs' },
  { label: t('componentsProjectTabDomain'), path: '/domain' },
  { label: t('componentsProjectTabSettings'), path: '/settings' },
] as const;

export default function ProjectLayout() {
  const { id } = useParams<{ id: string }>();

  const deployMutation = useTriggerDeploy();

  const { data: project, isLoading } = useQuery({
    queryKey: ['project', id],
    queryFn: () => fetchProject(id!),
    enabled: !!id,
  });

  /**
   * QA F-14: раньше здесь стояли ДВЕ кнопки — «Пересобрать» и «Задеплоить
   * последний», и владелец выбирал между ними до того, как узнавал, нужен ли
   * выбор. Список коммитов — тот же ключ кэша, что грузит вкладка «Обзор»
   * (`['commits', id]`), поэтому знание «какой коммит последний» достаётся
   * бесплатно: react-query отдаёт его из кэша, а не вторым запросом.
   */
  const { data: commits } = useQuery({
    queryKey: ['commits', id],
    queryFn: () => fetchCommits(id!),
    enabled: !!id,
    retry: shouldRetryCommits,
    refetchOnWindowFocus: false,
  });

  // Deploy the latest commit (backend resolves it when no SHA is given).
  // Proper feedback + navigation to the live console (AUDIT T1.6).
  //
  // QA F-41: переход шёл на `deploys/current` — «последний активный деплой,
  // какой бы он ни был». Со страницы старого деплоя это выглядело как «ничего
  // не произошло»: адрес менялся на псевдо-id, коммит и сообщение оставались от
  // прошлого деплоя, и понять, что открыт другой, было нельзя. Теперь сервер
  // возвращает id запущенного деплоя, и открывается именно его страница.
  // Одна кнопка, два исхода: свежий коммит — деплой молча; тот же самый —
  // диалог «пересобрать всё равно». Ветка пересборки — существующий
  // `useRebuildDeploy` (force + свой currentSha), то есть ровно то, что
  // делала отдельная кнопка «Пересобрать»: сборка без пропуска, применяющая
  // изменённые переменные окружения.
  const action = deployLatestAction(project?.currentSha, commits?.[0]?.sha);
  const { rebuild, isPending: isRebuilding } = useRebuildDeploy(
    id,
    project?.currentSha,
    action === 'rebuild' ? REBUILD_SAME_COMMIT_CONFIRM : {},
  );
  const isBusy = isRebuilding || deployMutation.isPending;

  return (
    <div>
      {/* Header: project name + live address + deploy button */}
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 items-start gap-3">
          {!isLoading && (
            <SiteFavicon name={project?.name ?? ''} projectId={project?.id} size={32} />
          )}
          <div className="min-w-0 space-y-1">
            {isLoading ? (
              <div className="h-7 w-48 animate-pulse rounded bg-muted" />
            ) : (
              <h1 className="text-xl font-semibold text-foreground">
                {project?.name ?? t('componentsProjectFallbackName')}
              </h1>
            )}
            {/* The address is what you want one click away from every tab. */}
            {id && <ProjectPrimaryAddress projectId={id} />}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="sm"
            onClick={() => (action === 'rebuild' ? void rebuild() : deployMutation.mutate(id!))}
            disabled={isLoading || isBusy || project?.status === 'deploying'}
            className="gap-1.5"
            title={
              action === 'rebuild'
                ? t('componentsProjectDeployRebuildTitle')
                : t('componentsProjectDeployTitle')
            }
          >
            {isBusy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : action === 'rebuild' ? (
              <RotateCw className="h-3.5 w-3.5" />
            ) : (
              <Rocket className="h-3.5 w-3.5" />
            )}
            {t('componentsProjectDeployLatest')}
          </Button>
        </div>
      </div>

      {/* Tab navigation */}
      <div className="mt-4 flex gap-1 overflow-x-auto">
        {TABS.map((tab) => (
          <NavLink
            key={tab.path}
            to={`/projects/${id}${tab.path}`}
            end={tab.path === ''}
            className={({ isActive }) =>
              cn(
                'shrink-0 border-b-2 px-3 py-2 text-sm transition-colors',
                isActive
                  ? 'border-ring font-medium text-foreground'
                  : 'border-transparent text-muted-foreground hover:border-border hover:text-foreground',
              )
            }
          >
            {tab.label}
          </NavLink>
        ))}
      </div>

      <Separator />

      {/* Tab content */}
      <div className="pt-6">
        <Outlet />
      </div>
    </div>
  );
}
