import { useState, useEffect, useRef } from 'react';
import { Link, NavLink, Outlet, useParams, useNavigate } from 'react-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  ArrowLeft,
  Server,
  Globe,
  Gauge,
  ExternalLink,
  AlertCircle,
  Clock,
  RotateCw,
  MemoryStick,
} from 'lucide-react';
import { pickPrimaryOf, type UpdateServiceInput } from '@fd/shared';

import { fetchProject } from '@/api/projects';
import { updateService, deleteService, fetchServiceUnitStatus } from '@/api/services';
import {
  Button,
  Input,
  Label,
  Badge,
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  CardFooter,
  Separator,
  Skeleton,
  Alert,
  AlertTitle,
  AlertDescription,
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  TooltipProvider,
} from '@fd/uikit';
import { confirmAction } from '@/components/confirm-dialog';
import { StatusBadge } from '@/components/status-badge';
import { ProjectAddressLinks } from '@/components/project-addresses';
import { LogViewer, LogViewerSkeleton } from '@/components/log-viewer';
import { ServiceEnvSet } from '@/components/service-env-set';
import { shouldSeedForm } from '@/lib/form-seed';
import {
  serviceFormFields,
  isServiceFormDirty,
  SERVICE_CONFIG_FIELDS,
  SERVICE_LIMIT_FIELDS,
} from '@/lib/service-settings-form';
import { mutationErrorText } from '@/lib/mutation-error';
import { cn } from '@/lib/utils';
import {
  STATUS_COLORS,
  SERVICE_RUNTIME_LABELS,
  SERVICE_ROLE_LABELS,
  SERVICE_RUNTIME_COLORS,
  POLLING_INTERVALS,
} from '@/lib/constants';
import { ru, t } from '@/i18n';

// ── Shared data hook ────────────────────────────────────────────
/**
 * Route is by service NAME, not id (D-P3-3: readable URLs) — resolved
 * against `ProjectDetail.services` (already fetched by every project page
 * under the `['project', id]` key, so this costs no extra request once the
 * project is in cache).
 *
 * «Главный» (primary) — тот же ответ, что у сервера: `pickPrimaryOf`
 * (@fd/shared), первый `web`/`static` в списке. Список приходит в порядке
 * разрешения (`listServices` → `serviceResolveOrder`, т.е. порядок
 * `services[]` из `frostdeploy.json`), поэтому «первый по списку» здесь
 * значит то же, что и в пайплайне с Caddy. Раньше тут стояло собственное
 * `services[0]`, и на проекте, у которого первым в файле объявлен воркер,
 * панель подписывала платформенный адрес под сервисом, который его не
 * получает (инвариант 19 карты docs/map/pipeline.md).
 */
function useServiceContext() {
  const { id, name } = useParams<{ id: string; name: string }>();
  const projectId = id ?? '';

  const {
    data: project,
    isLoading,
    error,
  } = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => fetchProject(projectId),
    enabled: !!projectId,
  });

  const service = project?.services.find((s) => s.name === name);
  const primary = project ? pickPrimaryOf(project.services) : undefined;
  const isPrimary = !!service && primary?.id === service.id;

  return { projectId, name: name ?? '', project, service, isPrimary, isLoading, error };
}

// ── Unit status helpers (Status tab's "Процесс" panel, spec T4.2) ─
// systemd's ActiveState vocabulary (active/failed/activating/…) is distinct
// from the app-level Service.status enum (created/active/deploying/…), so
// this gets its own small label/color maps rather than reusing STATUS_COLORS.
const UNIT_STATE_LABELS: Record<string, string> = {
  active: t('projectsServiceUnitActive'),
  reloading: t('projectsServiceUnitReloading'),
  inactive: t('projectsServiceUnitInactive'),
  deactivating: t('projectsServiceUnitDeactivating'),
  activating: t('projectsServiceUnitActivating'),
  failed: t('projectsServiceUnitFailed'),
  unknown: t('projectsServiceUnitUnknown'),
};

const UNIT_STATE_DOT: Record<string, string> = {
  active: 'bg-status-success',
  reloading: 'bg-status-building',
  activating: 'bg-status-building',
  deactivating: 'bg-status-warning',
  inactive: 'bg-status-idle',
  failed: 'bg-status-error',
  unknown: 'bg-status-idle',
};

const UNIT_STATE_TEXT: Record<string, string> = {
  active: 'text-status-success',
  reloading: 'text-status-building',
  activating: 'text-status-building',
  deactivating: 'text-status-warning',
  inactive: 'text-status-idle',
  failed: 'text-status-error',
  unknown: 'text-status-idle',
};

/** Localized "N д N ч" / "N ч N мин" / "N мин" / "N сек" since `activeSince`, or the raw string if it doesn't parse as a date. */
function formatUptime(activeSince: string): string {
  const since = new Date(activeSince);
  if (Number.isNaN(since.getTime())) return activeSince;
  const diffSec = Math.max(0, Math.floor((Date.now() - since.getTime()) / 1000));
  const days = Math.floor(diffSec / 86_400);
  const hours = Math.floor((diffSec % 86_400) / 3_600);
  const mins = Math.floor((diffSec % 3_600) / 60);
  if (days > 0) return ru.projectsServiceUptimeDays(days, hours);
  if (hours > 0) return ru.projectsServiceUptimeHours(hours, mins);
  if (mins > 0) return ru.projectsServiceUptimeMinutes(mins);
  return ru.projectsServiceUptimeSeconds(diffSec);
}

/** Humanized МБ/ГБ for MemoryCurrent bytes. */
function formatMemory(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) {
    return ru.projectsServiceMemoryMb(String(mb < 10 ? mb.toFixed(1) : Math.round(mb)));
  }
  return ru.projectsServiceMemoryGb((mb / 1024).toFixed(2));
}

const TABS = [
  { label: t('projectsServiceTabStatus'), path: '' },
  { label: t('projectsServiceTabLogs'), path: '/logs' },
  { label: t('projectsServiceTabEnv'), path: '/env' },
  { label: t('projectsServiceTabSettings'), path: '/settings' },
] as const;

// ── Layout (route element for /projects/:id/services/:name) ────
export default function ServiceDetailPage() {
  const { projectId, name, project, service, isLoading, error } = useServiceContext();

  if (isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-4 w-32" />
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-9 w-full max-w-md" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </div>
    );
  }

  if (error) {
    return (
      <Alert variant="destructive">
        <AlertCircle className="h-4 w-4" />
        <AlertTitle>{t('projectsLoadError')}</AlertTitle>
        <AlertDescription>{error.message}</AlertDescription>
      </Alert>
    );
  }

  if (!project) return null;

  if (!service) {
    return (
      <div className="space-y-4">
        <Link
          to={`/projects/${projectId}`}
          className="inline-flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          {project.name}
        </Link>
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>{t('projectsServiceNotFound')}</AlertTitle>
          <AlertDescription>{ru.projectsServiceNotFoundDescription(name)}</AlertDescription>
        </Alert>
      </div>
    );
  }

  const statusKey = service.status as keyof typeof STATUS_COLORS;

  return (
    <div>
      {/* Breadcrumb back-link — this page lives outside ProjectLayout so it
          does not inherit the project header/tabs; this is the one click
          back to them. */}
      <Link
        to={`/projects/${projectId}`}
        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        {project.name}
      </Link>

      <div className="mt-2 flex flex-wrap items-center gap-2.5">
        <span
          className={cn(
            'h-2.5 w-2.5 shrink-0 rounded-full',
            STATUS_COLORS[statusKey] ?? 'bg-status-idle',
          )}
        />
        <h1 className="text-xl font-semibold text-foreground">{service.name}</h1>
        <Badge
          variant="outline"
          className={cn(
            'border-0 px-1.5 py-0 font-normal',
            SERVICE_RUNTIME_COLORS[service.runtime],
          )}
        >
          {SERVICE_RUNTIME_LABELS[service.runtime]}
        </Badge>
        {service.runtime !== 'static' && (
          <Badge
            variant="outline"
            className="border-0 bg-muted px-1.5 py-0 font-normal text-muted-foreground"
          >
            {SERVICE_ROLE_LABELS[service.role]}
          </Badge>
        )}
      </div>

      {/* Tab navigation — same shell idiom as ProjectLayout */}
      <div className="mt-4 flex gap-1 overflow-x-auto">
        {TABS.map((tab) => (
          <NavLink
            key={tab.path}
            to={`/projects/${projectId}/services/${name}${tab.path}`}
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

      <div className="pt-6">
        <Outlet />
      </div>
    </div>
  );
}

// ── Status tab ───────────────────────────────────────────────────
export function ServiceStatusTab() {
  const { projectId, service, isPrimary, isLoading } = useServiceContext();

  // Static services have no process to poll — the request is skipped rather
  // than made and discarded, and the panel below never renders for them.
  const unitStatusQuery = useQuery({
    queryKey: ['service-unit-status', projectId, service?.id],
    queryFn: () => fetchServiceUnitStatus(projectId, service!.id),
    enabled: !!projectId && !!service && service.runtime !== 'static',
    refetchInterval: POLLING_INTERVALS.systemMetrics,
    // Keep showing the last good snapshot across polls/transient 502s instead
    // of flashing a skeleton every 10s.
    placeholderData: (previous) => previous,
    retry: false,
  });

  if (isLoading || !service) {
    return (
      <div className="grid gap-4 sm:grid-cols-2">
        <Skeleton className="h-40 w-full rounded-xl" />
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    );
  }

  const limits = [
    service.memMax && ru.projectsServiceLimitMem(service.memMax),
    service.cpuQuota && ru.projectsServiceLimitCpu(service.cpuQuota),
    service.limitNofile && ru.projectsServiceLimitNofile(service.limitNofile),
  ].filter(Boolean) as string[];

  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium text-muted-foreground">
            {t('projectsServiceCardStatus')}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <StatusBadge status={service.status} />
          <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
            <Server className="h-3.5 w-3.5" />
            <span>{SERVICE_RUNTIME_LABELS[service.runtime]}</span>
            {service.runtime !== 'static' && <span>· {SERVICE_ROLE_LABELS[service.role]}</span>}
          </div>
          <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
            <Globe className="h-3.5 w-3.5" />
            {service.port ? (
              <span>:{service.port}</span>
            ) : service.runtime === 'static' ? (
              <span>{t('projectsServiceStaticNoPort')}</span>
            ) : (
              <span>{t('projectsServiceWorkerNoPort')}</span>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium text-muted-foreground">
            {t('projectsServiceCardAddresses')}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          {service.domain && (
            <a
              href={`https://${service.domain}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-sm text-link hover:underline"
            >
              <Globe className="h-3.5 w-3.5" />
              {service.domain}
              <ExternalLink className="h-3 w-3" />
            </a>
          )}
          {isPrimary ? (
            <div>
              <p className="mb-1 text-xs text-muted-foreground">
                {t('projectsServicePlatformAddress')}
              </p>
              <ProjectAddressLinks projectId={projectId} />
            </div>
          ) : (
            !service.domain && (
              <p className="text-sm text-muted-foreground">{t('projectsServiceNoDomain')}</p>
            )
          )}
        </CardContent>
      </Card>

      {/* Live systemd snapshot (spec T4.2) — no unit to poll for a static
          service (no process), so the whole card is omitted rather than
          shown empty. */}
      {service.runtime !== 'static' && (
        <Card className="sm:col-span-2">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              {t('projectsServiceCardProcess')}
            </CardTitle>
          </CardHeader>
          <CardContent>
            {unitStatusQuery.isError ? (
              <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
                <AlertCircle className="h-3.5 w-3.5" />
                <span>{t('projectsServiceUnitUnavailable')}</span>
              </div>
            ) : unitStatusQuery.isLoading ? (
              <Skeleton className="h-6 w-64" />
            ) : unitStatusQuery.data?.unit ? (
              <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
                <Badge
                  variant="outline"
                  className={cn(
                    'gap-1.5',
                    UNIT_STATE_TEXT[unitStatusQuery.data.unit.activeState] ??
                      UNIT_STATE_TEXT.unknown,
                  )}
                >
                  <span
                    className={cn(
                      'inline-block h-2 w-2 rounded-full',
                      UNIT_STATE_DOT[unitStatusQuery.data.unit.activeState] ??
                        UNIT_STATE_DOT.unknown,
                    )}
                  />
                  {UNIT_STATE_LABELS[unitStatusQuery.data.unit.activeState] ??
                    unitStatusQuery.data.unit.activeState}
                </Badge>
                {unitStatusQuery.data.unit.activeSince && (
                  <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
                    <Clock className="h-3.5 w-3.5" />
                    <span>
                      {ru.projectsServiceUptimeLabel(
                        formatUptime(unitStatusQuery.data.unit.activeSince),
                      )}
                    </span>
                  </div>
                )}
                <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
                  <RotateCw className="h-3.5 w-3.5" />
                  <span>
                    {ru.projectsServiceRestartsLabel(unitStatusQuery.data.unit.nRestarts)}
                  </span>
                </div>
                {unitStatusQuery.data.unit.memoryBytes != null && (
                  <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
                    <MemoryStick className="h-3.5 w-3.5" />
                    <span>
                      {ru.projectsServiceMemoryLabel(
                        formatMemory(unitStatusQuery.data.unit.memoryBytes),
                      )}
                    </span>
                  </div>
                )}
              </div>
            ) : unitStatusQuery.data && unitStatusQuery.data.reason === 'guest' ? (
              <p className="text-sm text-muted-foreground">{t('projectsServiceUnitGuest')}</p>
            ) : null}
          </CardContent>
        </Card>
      )}

      <Card className="sm:col-span-2">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium text-muted-foreground">
            {t('projectsServiceCardCommands')}
          </CardTitle>
          <CardDescription>{t('projectsServiceCommandsReadonly')}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2">
          <div>
            <p className="text-xs text-muted-foreground">{t('projectsFieldBuildCommand')}</p>
            <code className="mt-1 block truncate rounded bg-muted px-2 py-1 text-xs">
              {service.buildCmd || '—'}
            </code>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('projectsFieldStartCommand')}</p>
            <code className="mt-1 block truncate rounded bg-muted px-2 py-1 text-xs">
              {service.startCmd || '—'}
            </code>
          </div>
        </CardContent>
      </Card>

      <Card className="sm:col-span-2">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium text-muted-foreground">
            {t('projectsServiceCardLimits')}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {limits.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('projectsServiceNoLimits')}</p>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
              <Gauge className="h-3.5 w-3.5" />
              {limits.join(' · ')}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

// ── Logs tab ─────────────────────────────────────────────────────
export function ServiceLogsTab() {
  const { service, isLoading } = useServiceContext();

  if (isLoading || !service) {
    return <LogViewerSkeleton />;
  }

  return (
    <LogViewer
      serviceName={service.serviceName}
      hasRuntime={service.runtime !== 'static'}
      noRuntimeTitle={t('projectsServiceLogsStaticTitle')}
      noRuntimeDescription={t('projectsServiceLogsStaticHint')}
    />
  );
}

// ── Env tab ──────────────────────────────────────────────────────
export function ServiceEnvTab() {
  const { projectId, service, isLoading } = useServiceContext();

  if (isLoading || !service) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-32 w-full rounded-xl" />
        <Skeleton className="h-[420px] w-full rounded-xl" />
      </div>
    );
  }

  return <ServiceEnvSet projectId={projectId} service={service} />;
}

// ── Settings tab ─────────────────────────────────────────────────
export function ServiceSettingsTab() {
  const { projectId, project, service, isLoading } = useServiceContext();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [rootDir, setRootDir] = useState('');
  const [buildCmd, setBuildCmd] = useState('');
  const [startCmd, setStartCmd] = useState('');
  const [outputDir, setOutputDir] = useState('');
  const [healthcheckPath, setHealthcheckPath] = useState('');
  const [domain, setDomain] = useState('');
  const [memMax, setMemMax] = useState('');
  const [cpuQuota, setCpuQuota] = useState('');
  const [limitNofile, setLimitNofile] = useState('');

  /**
   * ROADMAP §3.24a, инвариант 10 карты docs/map/ui.md. Раньше этот эффект
   * пересевал ВСЕ девять полей на каждый новый объект `service` — а `service`
   * это `project.services.find(...)`, то есть новая ссылка на каждый ответ
   * ключа `['project', id]`. Ждать соседней мутации не требовалось: с
   * `refetchOnWindowFocus` (ui/src/app.tsx) достаточно было уйти на другую
   * вкладку браузера и вернуться — набранное молча заменялось тем, что лежит
   * в базе. Теперь засев ровно один раз на сервис.
   */
  const seededServiceIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!service) return;
    if (!shouldSeedForm(seededServiceIdRef.current, service.id)) return;
    seededServiceIdRef.current = service.id;

    const fields = serviceFormFields(service);
    setRootDir(fields.rootDir);
    setBuildCmd(fields.buildCmd);
    setStartCmd(fields.startCmd);
    setOutputDir(fields.outputDir);
    setHealthcheckPath(fields.healthcheckPath);
    setDomain(fields.domain);
    setMemMax(fields.memMax);
    setCpuQuota(fields.cpuQuota);
    setLimitNofile(fields.limitNofile);
  }, [service]);

  // Форма больше не откатывается сама — значит владельцу нужно видеть, что на
  // экране намерение, а не то, что уже применено к systemd-юниту. Признак свой
  // у каждой кнопки: они сохраняют разные наборы полей.
  const draft = {
    rootDir,
    buildCmd,
    startCmd,
    outputDir,
    healthcheckPath,
    domain,
    memMax,
    cpuQuota,
    limitNofile,
  };
  const configDirty = isServiceFormDirty(service, draft, SERVICE_CONFIG_FIELDS);
  const limitsDirty = isServiceFormDirty(service, draft, SERVICE_LIMIT_FIELDS);

  const updateMutation = useMutation({
    mutationFn: (patch: UpdateServiceInput) => updateService(projectId, service!.id, patch),
    onSuccess: () => {
      toast.success(t('projectsSettingsSaved'));
      // Сохранение — единственный момент, когда форма перестаёт быть черновиком
      // владельца: разрешаем ОДИН повторный засев, чтобы на экран приехало то,
      // что сервер записал на самом деле (пустой healthcheck он нормализует в
      // «/», и без этого признак «не сохранено» горел бы вечно).
      seededServiceIdRef.current = null;
      queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    },
    onError: (err) => toast.error(mutationErrorText(err, t('projectsServiceSaveFailed'))),
  });

  const deleteMutation = useMutation({
    mutationFn: () => deleteService(projectId, service!.id),
    onSuccess: () => {
      toast.success(t('projectsServiceDeleted'));
      queryClient.invalidateQueries({ queryKey: ['project', projectId] });
      navigate(`/projects/${projectId}`);
    },
    onError: (err) => toast.error(mutationErrorText(err, t('projectsServiceDeleteFailed'))),
  });

  /**
   * ROADMAP §3.24c: подтверждение вызывается императивно — своё состояние
   * диалога здесь ничего не добавляло, только требовало гасить его в
   * `onError`. Набор имени сервиса сохранён: удаление необратимо (AUDIT T3.6),
   * `requireTyping` у `confirmAction` по умолчанию ВЫКЛЮЧЕН, поэтому он задан
   * явно.
   */
  const askDelete = async () => {
    const confirmed = await confirmAction({
      title: t('projectsServiceDeleteTitle'),
      description: ru.projectsServiceDeleteDescription(service!.name),
      confirmText: service!.name,
      requireTyping: true,
    });
    if (!confirmed) return;
    deleteMutation.mutate();
  };

  const handleSaveConfig = () => {
    updateMutation.mutate({
      rootDir: rootDir.trim() || null,
      buildCmd: buildCmd.trim() || null,
      startCmd: startCmd.trim() || null,
      outputDir: outputDir.trim() || null,
      // F3: static has no process to healthcheck — `role` defaults to 'web'
      // even for static services, so gating on role alone showed/submitted a
      // meaningless field for them.
      ...(service?.runtime !== 'static' && service?.role === 'web'
        ? { healthcheckPath: healthcheckPath.trim() || '/' }
        : {}),
      domain: domain.trim() || null,
    });
  };

  const handleSaveLimits = () => {
    const trimmedNofile = limitNofile.trim();
    const parsedNofile = trimmedNofile ? Number(trimmedNofile) : null;
    if (
      trimmedNofile &&
      (!Number.isInteger(parsedNofile) ||
        (parsedNofile as number) < 1024 ||
        (parsedNofile as number) > 1_048_576)
    ) {
      toast.error(t('projectsServiceNofileRange'));
      return;
    }
    updateMutation.mutate({
      memMax: memMax.trim() || null,
      cpuQuota: cpuQuota.trim() || null,
      limitNofile: parsedNofile,
    });
  };

  if (isLoading || !project || !service) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-[420px] w-full rounded-xl" />
        <Skeleton className="h-[160px] w-full rounded-xl" />
      </div>
    );
  }

  const isLastService = project.services.length <= 1;

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>{t('projectsBuildConfigTitle')}</CardTitle>
          <CardDescription>{t('projectsServiceBuildConfigDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="svc-rootDir">{t('projectsFieldRootDir')}</Label>
            <Input
              id="svc-rootDir"
              value={rootDir}
              onChange={(e) => setRootDir(e.target.value)}
              placeholder={t('projectsFieldRootDirPlaceholder')}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="svc-buildCmd">{t('projectsFieldBuildCommand')}</Label>
            <Input
              id="svc-buildCmd"
              value={buildCmd}
              onChange={(e) => setBuildCmd(e.target.value)}
              placeholder="npm run build"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="svc-startCmd">{t('projectsFieldStartCommand')}</Label>
            <Input
              id="svc-startCmd"
              value={startCmd}
              onChange={(e) => setStartCmd(e.target.value)}
              placeholder="npm start"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="svc-outputDir">{t('projectsFieldOutputDir')}</Label>
            <Input
              id="svc-outputDir"
              value={outputDir}
              onChange={(e) => setOutputDir(e.target.value)}
              placeholder="dist"
            />
          </div>
          {service.runtime !== 'static' && service.role === 'web' && (
            <div className="space-y-2">
              <Label htmlFor="svc-healthcheck">{t('projectsFieldHealthcheckPath')}</Label>
              <Input
                id="svc-healthcheck"
                value={healthcheckPath}
                onChange={(e) => setHealthcheckPath(e.target.value)}
                placeholder="/"
              />
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor="svc-domain">{t('projectsServiceFieldDomain')}</Label>
            <Input
              id="svc-domain"
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="api.example.com"
            />
          </div>

          {/* Read-only identity — immutable after creation (service-service.ts's IMMUTABLE_FIELDS) */}
          <div className="space-y-2">
            <Label>{t('projectsServiceFieldName')}</Label>
            <Input value={service.name} disabled />
            <p className="text-xs text-muted-foreground">{t('projectsImmutableAfterCreate')}</p>
          </div>
          <div className="space-y-2">
            <Label>{t('projectsServiceFieldRuntime')}</Label>
            <Input value={SERVICE_RUNTIME_LABELS[service.runtime]} disabled />
            <p className="text-xs text-muted-foreground">{t('projectsImmutableAfterCreate')}</p>
          </div>
          <div className="space-y-2">
            <Label>{t('projectsServiceFieldRole')}</Label>
            <Input
              value={service.runtime === 'static' ? '—' : SERVICE_ROLE_LABELS[service.role]}
              disabled
            />
            <p className="text-xs text-muted-foreground">{t('projectsImmutableAfterCreate')}</p>
          </div>
        </CardContent>
        <CardFooter className="gap-3">
          <Button onClick={handleSaveConfig} disabled={updateMutation.isPending}>
            {updateMutation.isPending ? t('projectsSaving') : t('commonSave')}
          </Button>
          {configDirty && (
            <span className="text-xs font-medium text-status-warning">
              {t('projectsServiceConfigDirty')}
            </span>
          )}
        </CardFooter>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('projectsResourceLimitsTitle')}</CardTitle>
          <CardDescription>{t('projectsServiceLimitsDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-3">
          <div className="space-y-2">
            <Label htmlFor="svc-memMax">{t('projectsFieldMemMax')}</Label>
            <Input
              id="svc-memMax"
              value={memMax}
              onChange={(e) => setMemMax(e.target.value.trim())}
              placeholder="512M"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="svc-cpuQuota">{t('projectsFieldCpuQuota')}</Label>
            <Input
              id="svc-cpuQuota"
              value={cpuQuota}
              onChange={(e) => setCpuQuota(e.target.value.trim())}
              placeholder="50%"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="svc-limitNofile">{t('projectsFieldLimitNofile')}</Label>
            <Input
              id="svc-limitNofile"
              value={limitNofile}
              onChange={(e) => setLimitNofile(e.target.value.trim())}
              placeholder="65536"
            />
          </div>
        </CardContent>
        <CardFooter className="gap-3">
          <Button onClick={handleSaveLimits} disabled={updateMutation.isPending}>
            {updateMutation.isPending ? t('projectsSaving') : t('projectsSaveLimits')}
          </Button>
          {limitsDirty && (
            <span className="text-xs font-medium text-status-warning">
              {t('projectsServiceLimitsDirty')}
            </span>
          )}
        </CardFooter>
      </Card>

      <Separator />

      {/* Опасная зона рисуется ТЕМ ЖЕ набором классов, что на
          `project-settings.tsx`, — это одна идиома на две страницы.
          `--destructive-text`, а не `--destructive`: последний в тёмной теме
          тёмно-бордовая заливка (#7f1d1d), и рамка на 30% от неё почти
          неотличима от обычного `--border`, то есть карточка переставала
          выглядеть опасной именно там, где тема стоит по умолчанию. */}
      <Card className="border-destructive-text/30">
        <CardHeader>
          <CardTitle className="text-destructive-text">{t('projectsDangerZone')}</CardTitle>
          <CardDescription>{t('projectsServiceDangerDescription')}</CardDescription>
        </CardHeader>
        <CardContent>
          {isLastService ? (
            <TooltipProvider delayDuration={200}>
              <Tooltip>
                <TooltipTrigger asChild>
                  {/* disabled-кнопка не генерирует pointer-события — Radix-триггер
                      вешаем на span-обёртку, канонический приём (I2, финальное
                      ревью поставки 3) */}
                  <span tabIndex={0} className="inline-flex">
                    <Button variant="destructive" disabled>
                      {t('projectsServiceDeleteButton')}
                    </Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top">{t('projectsServiceLastServiceHint')}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : (
            <Button
              variant="destructive"
              onClick={() => void askDelete()}
              disabled={deleteMutation.isPending}
            >
              {t('projectsServiceDeleteButton')}
            </Button>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
