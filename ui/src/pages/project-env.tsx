import { useMemo, useState } from 'react';
import { useParams } from 'react-router';
import { useQuery, useQueries } from '@tanstack/react-query';
import { AlertCircle, RotateCw, Loader2 } from 'lucide-react';

import { fetchProject, fetchEnvVars } from '@/api/projects';
import { EnvEditorCard } from '@/components/env-editor-card';
import { ServiceEnvSet } from '@/components/service-env-set';
import { overridesByKey } from '@/lib/env-scope';
import { useRebuildDeploy } from '@/hooks/use-rebuild-deploy';
import { Alert, AlertTitle, AlertDescription, Button, Skeleton } from '@fd/uikit';
import { cn } from '@/lib/utils';
import { t } from '@/i18n';

/**
 * Amber heads-up when `project.envStale` — env vars were saved after the
 * point the last successful deploy read them (server/src/services/env-stale.ts).
 * The «Пересобрать» action here is the SAME `useRebuildDeploy` mutation as
 * the header button (project-layout.tsx): force + the current commit's sha,
 * so it actually rebuilds rather than getting skipped as "already deployed".
 * Once that deploy completes, deploy-console.tsx invalidates `['project', id]`
 * on its own (isComplete effect) — so by the time anyone navigates back here,
 * `envStale` has already flipped to false and this banner is gone; no extra
 * invalidation needed on this page.
 *
 * `currentSha` is null when there has never been a successful deploy —
 * `envStale` reads true in that case too (nothing has ever "caught up" to
 * the env), but there's nothing to rebuild yet (env-redeploy Task 4 fix
 * round 1, F2: this used to render a «Пересобрать» button that was
 * permanently disabled, a dead end straight out of "new project → first
 * deploy fails → add env vars"). Branch the copy instead and drop the
 * action entirely; the header's own «Пересобрать» stays disabled the same
 * way, which is the correct state — deploy first via «Задеплоить последний».
 *
 * F3: also disabled while `status === 'deploying'`, matching the header
 * button's guard — the two rebuild entry points each own their pending
 * state (`useRebuildDeploy` isn't shared across components), so without
 * this the banner's button stayed clickable during an in-flight deploy
 * kicked off from the header.
 */
function EnvStaleBanner({
  projectId,
  currentSha,
  status,
}: {
  projectId: string;
  currentSha: string | null | undefined;
  status: string | undefined;
}) {
  const { rebuild, isPending } = useRebuildDeploy(projectId, currentSha);

  return (
    <Alert variant="warning" className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-start gap-2">
        <AlertCircle className="h-4 w-4 shrink-0" />
        <div>
          <AlertTitle className="mb-0">{t('projectsEnvStaleTitle')}</AlertTitle>
          <AlertDescription>
            {currentSha ? t('projectsEnvStaleRebuild') : t('projectsEnvStaleNeverDeployed')}
          </AlertDescription>
        </div>
      </div>
      {currentSha && (
        <Button
          size="sm"
          variant="outline"
          onClick={rebuild}
          disabled={isPending || status === 'deploying'}
          className="gap-1.5 border-status-warning/40 text-status-warning hover:bg-status-warning/10"
          title={t('projectsEnvRebuildHint')}
        >
          {isPending ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <RotateCw className="h-3.5 w-3.5" />
          )}
          {t('projectsRebuild')}
        </Button>
      )}
    </Alert>
  );
}

/**
 * Explanatory copy for the project's SHARED scope only — the "Общие" tab of
 * a multi-service project and the plain editor of a single-service project.
 * Passed in as props rather than hardcoded inside `EnvEditorCard`, which a
 * service's own editor (`ServiceEnvSet`) also renders and must never show
 * this project-scope copy on.
 */
const SHARED_SCOPE_NOTE = t('projectsEnvSharedNote');
const SHARED_SCOPE_HINT = t('projectsEnvSharedHint');

export default function ProjectEnvPage() {
  const { id } = useParams<{ id: string }>();
  // `null` = the shared ("Общие") set; otherwise a service id.
  const [activeSet, setActiveSet] = useState<string | null>(null);

  const {
    data: project,
    isLoading,
    error,
  } = useQuery({
    queryKey: ['project', id],
    queryFn: () => fetchProject(id!),
    enabled: !!id,
  });

  const services = project?.services ?? [];

  // One query per service, same key ServiceEnvSet/EnvEditorCard already use
  // for a service's own scope — cache is shared, no duplicate fetches once
  // a service tab has been visited. React hooks can't be called in a loop
  // over a dynamic array, so this uses `useQueries` (already the pattern in
  // `dashboard.tsx`) instead of a per-service component.
  const serviceEnvQueries = useQueries({
    queries: services.map((service) => ({
      queryKey: ['project', id, 'env', service.id],
      queryFn: () => fetchEnvVars(id!, service.id),
      enabled: !!id,
    })),
  });

  // key -> names of services overriding that key, for the shared rows'
  // "переопределена в: …" caption. `undefined` while any per-service query
  // is still loading — no mark, no skeleton, no flicker (per spec) — and
  // for a single/no-service project, where the map is simply empty.
  const overriddenIn = useMemo(() => {
    if (services.length < 1) return undefined;
    if (serviceEnvQueries.some((q) => q.data === undefined)) return undefined;
    return overridesByKey(
      services.map((service, i) => ({
        id: service.id,
        name: service.name,
        rows: serviceEnvQueries[i]!.data!,
      })),
    );
  }, [services, serviceEnvQueries]);

  if (!id) return null;

  if (isLoading) {
    return <Skeleton className="h-[420px] w-full rounded-xl" />;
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

  // Single-service project (or the services list hasn't backfilled yet) —
  // exactly today's view (shared editor, no set switcher), plus the shared-
  // scope explainer copy; `overriddenIn` is `undefined` here (empty list).
  if (services.length < 2) {
    return (
      <div className="space-y-6">
        {project?.envStale && (
          <EnvStaleBanner projectId={id} currentSha={project.currentSha} status={project.status} />
        )}
        <EnvEditorCard
          projectId={id}
          note={SHARED_SCOPE_NOTE}
          secondaryHint={SHARED_SCOPE_HINT}
          overriddenIn={overriddenIn}
        />
      </div>
    );
  }

  const activeService = activeSet ? (services.find((s) => s.id === activeSet) ?? null) : null;

  return (
    <div className="space-y-6">
      {project?.envStale && (
        <EnvStaleBanner projectId={id} currentSha={project.currentSha} status={project.status} />
      )}

      {/* Set switcher — same border-b-2 tab idiom as ProjectLayout/ServiceDetail,
          but local state instead of routes: switching sets isn't navigation. */}
      <div className="flex gap-1 overflow-x-auto border-b border-border">
        <button
          type="button"
          onClick={() => setActiveSet(null)}
          className={cn(
            'shrink-0 border-b-2 px-3 py-2 text-sm transition-colors',
            activeSet === null
              ? 'border-ring font-medium text-foreground'
              : 'border-transparent text-muted-foreground hover:border-border hover:text-foreground',
          )}
        >
          {t('projectsEnvSharedTab')}
        </button>
        {services.map((service) => (
          <button
            key={service.id}
            type="button"
            onClick={() => setActiveSet(service.id)}
            className={cn(
              'shrink-0 border-b-2 px-3 py-2 text-sm transition-colors',
              activeSet === service.id
                ? 'border-ring font-medium text-foreground'
                : 'border-transparent text-muted-foreground hover:border-border hover:text-foreground',
            )}
          >
            {service.name}
          </button>
        ))}
      </div>

      {activeService ? (
        <ServiceEnvSet projectId={id} service={activeService} />
      ) : (
        <EnvEditorCard
          projectId={id}
          note={SHARED_SCOPE_NOTE}
          secondaryHint={SHARED_SCOPE_HINT}
          overriddenIn={overriddenIn}
        />
      )}
    </div>
  );
}
