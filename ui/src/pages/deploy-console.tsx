import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { mutationErrorText } from '@/lib/mutation-error';
import {
  ArrowLeft,
  Ban,
  GitCommitHorizontal,
  Clock,
  Terminal,
  CheckCircle2,
  XCircle,
  Loader2,
  ExternalLink,
  RotateCw,
} from 'lucide-react';
import type { StepStatus, Service } from '@fd/shared';
import { cancelDeployment, fetchDeployment, fetchDeployments } from '@/api/deploys';
import { fetchProject } from '@/api/projects';
import { ProjectAddressLinks, useProjectPrimaryDomain } from '@/components/project-addresses';
import { useSSE, type SSEEvent } from '@/hooks/use-sse';
import { useElapsedTimer } from '@/hooks/use-elapsed-timer';
import { firstServerTimestamp, latestServerTimestamp } from '@/lib/deploy-timer';
import { useRebuildDeploy } from '@/hooks/use-rebuild-deploy';
import { DeployProgress, type ServiceStepGroup } from '@/components/deploy-progress';
import type { LogLine } from '@/components/deploy-log';
import { ServiceLogCard, type ServiceLogCardStatus } from '@/components/service-log-card';
import { StatusBadge } from '@/components/status-badge';
import { confirmAction } from '@/components/confirm-dialog';
import { Badge, Button, Skeleton } from '@fd/uikit';
import { canCancel } from '@/lib/deploy-cancel';
import {
  TERMINAL_STATUSES,
  buildDeployStepStrip,
  historicalDeployStepStrip,
} from '@/lib/deploy-steps';
import { groupDeployLogLines } from '@/lib/deploy-log-groups';
import { deployStreamUrl } from '@/lib/deploy-stream';
import { SERVICE_RUNTIME_LABELS } from '@/lib/constants';
import { formatDuration, formatRelativeTime, shortSha } from '@/lib/format';
import { ru, t } from '@/i18n';

/* ---------- helpers ---------- */

function buildLogs(events: SSEEvent[]): LogLine[] {
  const lines: LogLine[] = [];
  for (const e of events) {
    if (e.type === 'log') {
      lines.push({
        message: e.message as string,
        timestamp: e.timestamp as string,
        type: 'log',
        service: e.service,
      });
    } else if (e.type === 'error') {
      lines.push({
        message: (e.error as string) ?? (e.message as string) ?? 'Unknown error',
        timestamp: e.timestamp as string,
        type: 'error',
        /**
         * ROADMAP §3.50. Здесь стоял комментарий, утверждавший, что сервер
         * шлёт `service` на событии `error` «так же, как на `log`». НЕ шлёт:
         * тип события в `server/src/lib/sse.ts` этого поля не объявляет, а
         * эмитов ровно два — `deploy-pipeline.ts` и `guest-pipeline.ts`, и оба
         * отправляют только `error` + `timestamp` (третий, `terminalEvent` в
         * `routes/deploys.ts`, восстанавливает исход из строки БД и тем более
         * ничего о сервисе не знает).
         *
         * Значит, красной на мультисервисном деплое становится ПРОЕКТНАЯ
         * карточка, а не карточка упавшего сервиса, — и это честно: у панели
         * нет доказательства, чей это отказ. Гадать по последней строке лога
         * нельзя: `error` эмитится и на общих шагах (клон репозитория,
         * применение конфига Caddy), где виноватого сервиса не существует, а
         * покрасить невиновного хуже, чем не покрасить никого. Кто именно
         * упал, видно по его собственным строкам: они несут `service` и лежат
         * в его карточке.
         *
         * Поле оставлено прочитанным на случай, если серверная половина
         * появится (тогда достаточно расширить `SSEEvent` в `sse.ts`), — но
         * пока оно всегда `undefined`, и строка уходит в проектную группу.
         */
        service: e.service,
      });
    } else if (e.type === 'status') {
      lines.push({
        message: e.message as string,
        timestamp: e.timestamp as string,
        type: 'info',
      });
    } else if (e.type === 'complete') {
      lines.push({
        message: (e.message as string) ?? 'Deploy complete',
        timestamp: e.timestamp as string,
        type: 'info',
      });
    }
  }
  return lines;
}

// Matches the `[name] ` prefix the multi-mode pipeline writes into every
// per-service log line (deploy-pipeline.ts's `ls.log`) — lowercase
// alphanumeric-and-dash, same shape as the service-name validator
// (server/src/services/service-service.ts's SERVICE_NAME_RE). Anything else
// (an unprefixed legacy line, or a tool's own bracketed output) simply
// doesn't match and stays project-level.
const SERVICE_PREFIX_RE = /^\[([a-z0-9][a-z0-9-]{0,31})\]\s/;

/**
 * Attribute a persisted (historical) log line to a service by its leading
 * `[name] ` prefix (D-P3-4) — the prefix stays IN the message, unchanged
 * ("keep as-is", it's the historical fallback). A legacy deploy's lines never
 * carry one, so they fall through to project-level, same as "if
 * unattributable, project-level".
 *
 * `serviceNames` gates the match against the project's actual services: only
 * a bracket that exactly names one of them, on a project that actually has
 * 2+ services, is treated as attribution. A single-service (legacy) deploy's
 * logs are full of build-tool output that happens to be bracket-prefixed too
 * — `[vite]`, `[webpack]`, `[nodemon]` — and without this gate those lines
 * were falsely grouped into a phantom "vite" service section instead of
 * staying in the flat project-level log the way they always rendered.
 *
 * The pipeline never persists a real per-line timestamp (deploy-logs.ts's
 * appendDeployLog stores the raw message only), so every line gets the same
 * render-time stamp — this also fixes a pre-existing bug where the old parse
 * mistook a `[name]` prefix for a timestamp bracket and fed "web"/"bot" into
 * `new Date(...)`, rendering "Invalid Date" for every multi-service line.
 */
function parseHistoricalLogs(raw: string | null, serviceNames: ReadonlySet<string>): LogLine[] {
  if (!raw) return [];
  const timestamp = new Date().toISOString();
  const canAttribute = serviceNames.size >= 2;
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const prefix = line.match(SERVICE_PREFIX_RE)?.[1];
      return {
        timestamp,
        message: line,
        type: 'log' as const,
        service: canAttribute && prefix && serviceNames.has(prefix) ? prefix : undefined,
      };
    });
}

/**
 * Посервисные шаги мультисервисного деплоя. Условного `migrate` здесь нет
 * намеренно: список только заполняет карту, по последнему элементу которой
 * `isGroupDone` понимает, что карточка сервиса дозагрузилась, — а посадить
 * сюда шаг, которого у большинства сервисов не бывает, значило бы завести
 * вечно-`pending` хвост ровно того сорта, который вычищен из полосы
 * (`ui/src/lib/deploy-steps.ts`). Посервисные события `migrate`, если сервер
 * их шлёт, отбрасываются ниже как любое незнакомое имя — рисовать их всё
 * равно нечем: точечный ряд убран поставкой 2.
 */
const SERVICE_STEP_NAMES = ['install', 'build', 'env', 'restart', 'healthcheck'] as const;

/**
 * Per-service step status, live only — a historical deploy has no per-service
 * step events (only the persisted logs), so this stays empty for it and the
 * grouped strip below simply doesn't render (kept simple, per the brief).
 */
function buildServiceStepGroups(events: SSEEvent[]): ServiceStepGroup[] {
  const order: string[] = [];
  const byService = new Map<
    string,
    Map<string, { step: string; status: StepStatus; message?: string }>
  >();
  for (const e of events) {
    if (e.type !== 'step' || !e.service) continue;
    const svc = e.service;
    let steps = byService.get(svc);
    if (!steps) {
      steps = new Map();
      for (const s of SERVICE_STEP_NAMES) steps.set(s, { step: s, status: 'pending' });
      byService.set(svc, steps);
      order.push(svc);
    }
    const stepName = e.step as string;
    if (steps.has(stepName)) {
      steps.set(stepName, {
        step: stepName,
        status: e.status as StepStatus,
        message: e.message as string | undefined,
      });
    }
  }
  return order.map((svc) => ({ service: svc, steps: Array.from(byService.get(svc)!.values()) }));
}

/**
 * Whether a service's log group has finished (Task 5, spec §3.3 — a card
 * auto-collapses once its group is done). The whole deploy being over
 * (`!streaming`) always means every group is done. While still streaming,
 * the default/project-level group finishes exactly when the deploy does; a
 * real service's group finishes once its last tracked step (healthcheck)
 * has left `pending`/`running` — live-only data (`serviceStepGroups`), so a
 * service with no step events yet (or a historical deploy, which never gets
 * per-service step events at all) is simply treated as "still running" until
 * the whole deploy completes.
 */
function isGroupDone(
  service: string | undefined,
  streaming: boolean,
  serviceStepGroups: ServiceStepGroup[],
): boolean {
  if (!streaming) return true;
  if (service === undefined) return false;
  const steps = serviceStepGroups.find((g) => g.service === service)?.steps;
  const last = steps?.[steps.length - 1];
  if (!last) return false;
  return last.status === 'success' || last.status === 'failed' || last.status === 'skipped';
}

/**
 * I4 (final review): a historical deploy's `hasError` is computed off
 * `parseHistoricalLogs`, which never tags a line `type: 'error'` (the
 * persisted log is plain text — only LIVE events carry a real error type).
 * So a historical FAILED deploy always had `hasError=false` for every group,
 * `isGroupDone` was always true (`!streaming`), and `groupCardStatus` painted
 * every card green "Готово", auto-collapsed — hiding the exact failure the
 * owner opened the page to see.
 *
 * Non-live mode therefore ignores `hasError` entirely and takes the card's
 * status straight from the deploy's own `displayStatus` (failed/cancelled/
 * success) — the same value the page-level banner already trusts. Live mode
 * is unchanged: `hasError` (real error-typed SSE lines, now correctly
 * service-tagged — I5) wins outright, otherwise "done" maps to `success`,
 * "still going" maps to `building` (StatusBadge's existing animated
 * in-progress treatment — there's no separate "running" entry in the shared
 * status vocabulary).
 */
function groupCardStatus(
  hasError: boolean,
  done: boolean,
  isLive: boolean,
  displayStatus: string,
): ServiceLogCardStatus {
  if (!isLive) {
    if (displayStatus === 'failed') return 'failed';
    if (displayStatus === 'cancelled') return 'cancelled';
    return 'success';
  }
  if (hasError) return 'failed';
  return done ? 'success' : 'building';
}

/* ---------- component ---------- */

export default function DeployConsolePage() {
  const { id: projectId, deployId } = useParams<{ id: string; deployId: string }>();
  /** `deploys/current` — «тот деплой, который сейчас идёт», без имени. */
  const isCurrent = deployId === 'current';

  /* --- Query (a named deploy: its row, polled until it settles) --- */
  // A stored deploy can still be running (opened from the history table while
  // it works), so keep polling until it reaches a terminal status instead of
  // freezing on whatever the first read happened to catch.
  const { data: deployment, isLoading } = useQuery({
    queryKey: ['deployment', projectId, deployId],
    queryFn: () => fetchDeployment(projectId!, deployId!),
    enabled: !isCurrent && !!projectId && !!deployId,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status && TERMINAL_STATUSES.has(status) ? false : 2000;
    },
  });

  const stillRunning = !!deployment && !TERMINAL_STATUSES.has(deployment.status);

  /**
   * QA F-41. Живой лог был доступен только по псевдо-адресу `deploys/current`,
   * а страница КОНКРЕТНОГО, ещё идущего деплоя лишь опрашивала строку раз в две
   * секунды и предлагала ссылку «Живой лог →». Теперь панель после запуска
   * открывает страницу именно этого деплоя, и она обязана быть живой сама.
   *
   * Поток тот же самый (`GET /deploy/stream` отдаёт активный деплой проекта —
   * а активный он и есть, раз строка не в терминальном статусе) и начинается с
   * реплея сохранённого лога, так что открытая на середине страница ничего не
   * теряет.
   */
  const isLive = isCurrent || stillRunning;

  /**
   * Cancel-deploy review I1: `deploys/current` never carries a real id — the
   * SSE stream (`GET /deploy/stream`) resolves it purely server-side and
   * returns no X-Deployment-Id (unlike the POST that starts a deploy). The
   * cancel endpoint needs a real id, so resolve one client-side the same way
   * `selectStreamTarget` (routes/deploys.ts) does: the project's most recent
   * deployment row — not a guess, the identical "newest wins" rule the
   * server itself uses to pick the stream target.
   */
  const { data: currentDeployments } = useQuery({
    queryKey: ['deployments', projectId, 'latest-for-current'],
    queryFn: () => fetchDeployments(projectId!, 1, 1),
    enabled: isCurrent && !!projectId,
    // Only needs to bridge the brief race right after landing on `current`
    // (e.g. straight from project creation) where the deployment row isn't
    // written yet — once it resolves to an id, stop; the SSE stream is what
    // drives status/steps from then on, this is purely "what do I cancel".
    refetchInterval: (query) => (query.state.data?.items[0]?.id ? false : 2000),
  });
  const resolvedCurrentDeployId = currentDeployments?.items[0]?.id;
  const effectiveDeployId = isCurrent ? resolvedCurrentDeployId : deployId;

  /* --- SSE (live mode) --- */
  // §3.9: страница конкретного деплоя называет его серверу, `deploys/current`
  // — намеренно нет (см. `deployStreamUrl`). Без этого поток резолвился
  // сервером как «самый новый активный», и параллельный деплой того же
  // проекта уводил консоль на чужой лог.
  const sseUrl = isLive && projectId ? deployStreamUrl(projectId, deployId) : null;
  const { events, status: sseStatus, isComplete, error: sseError } = useSSE(sseUrl);

  const liveSteps = useMemo(() => buildDeployStepStrip(events), [events]);
  const liveLogs = useMemo(() => buildLogs(events), [events]);

  // Same key/fetcher as `project-layout.tsx` and `project-addresses.tsx`, so
  // this reuses whatever is already cached for the page shell instead of
  // firing a second request. Needed on EVERY route shape (including
  // `deploys/current`, Task 5) — service names/runtimes for the log-card
  // headers, and the project name for the default card's label, are only
  // available here.
  const { data: project } = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => fetchProject(projectId!),
    enabled: !!projectId,
  });
  const projectServiceNames = useMemo(
    () => new Set((project?.services ?? []).map((s) => s.name)),
    [project],
  );
  const serviceByName = useMemo(() => {
    const map = new Map<string, Service>();
    for (const s of project?.services ?? []) map.set(s.name, s);
    return map;
  }, [project]);

  /* --- Refresh the project once the deploy lands --- */
  // The address, the status badge and the deploy list all change at that moment;
  // without this the banner below could show a stale "no domain".
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!isLive || !isComplete || !projectId) return;
    queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    queryClient.invalidateQueries({ queryKey: ['project-addresses', projectId] });
    queryClient.invalidateQueries({ queryKey: ['deployments', projectId] });
    queryClient.invalidateQueries({ queryKey: ['projects'] });
  }, [isLive, isComplete, projectId, queryClient]);

  /* --- Derived data --- */
  // Живые события выигрывают, как только появятся. Пока поток ещё не отдал ни
  // одного (первые доли секунды после перехода на страницу), показываем то, что
  // уже сохранено, — иначе идущий деплой моргает пустым логом.
  const hasLiveEvents = events.length > 0;
  const fromLive = isLive && hasLiveEvents;
  const steps = fromLive
    ? liveSteps
    : deployment
      ? historicalDeployStepStrip(deployment.status, deployment.logs)
      : liveSteps;
  const logs = fromLive
    ? liveLogs
    : deployment
      ? parseHistoricalLogs(deployment.logs, projectServiceNames)
      : liveLogs;
  const isStreaming = isLive && !isComplete;

  // Карточка на сервис (Task 5, spec §3.3): группировка по `LogLine.service`,
  // клиентский кап N=5000 строк — `groupDeployLogLines` (юнит-тесты в
  // `ui/src/lib/__tests__`). Односервисный деплой никогда не тегирует
  // строку `service`, так что здесь всегда ровно одна группа (label —
  // имя проекта) и рендерится ровно одна карточка — «карточка на сервис»
  // выполняется буквально, без отдельной ветки для «плоского» случая.
  const logGroups = useMemo(
    () =>
      groupDeployLogLines(logs, { defaultLabel: project?.name ?? t('projectsConsoleDefaultCard') }),
    [logs, project?.name],
  );
  // No lines yet (page just opened, nothing streamed/persisted) — still show
  // one waiting card instead of an empty page.
  const displayGroups = useMemo(
    () =>
      logGroups.length > 0
        ? logGroups
        : [
            {
              service: undefined,
              label: project?.name ?? t('projectsConsoleDefaultCard'),
              lines: [] as LogLine[],
              hasError: false,
              truncatedCount: 0,
              durationMs: null,
            },
          ],
    [logGroups, project?.name],
  );
  const serviceStepGroups = useMemo(
    () => (isLive ? buildServiceStepGroups(events) : []),
    [isLive, events],
  );

  /* --- Status summary from events --- */
  const lastStatusEvent = [...events]
    .reverse()
    .find((e) => e.type === 'status' || e.type === 'complete' || e.type === 'error');
  const liveStatus =
    lastStatusEvent?.type === 'complete'
      ? 'success'
      : lastStatusEvent?.type === 'error'
        ? 'failed'
        : ((lastStatusEvent?.status as string) ?? 'building');

  // Поток свежее опроса, но только когда ему есть что сказать: для только что
  // открытой страницы идущего деплоя строка из базы точнее, чем «building» по
  // умолчанию.
  const displayStatus = fromLive ? liveStatus : (deployment?.status ?? liveStatus);
  // `isComplete && !sseError` alone is not enough once `useSSE` treats a
  // cancelled deploy as terminal too (I2 fix, use-sse.ts): isComplete flips
  // true for THAT case as well, and would have painted the "Деплой завершён —
  // сайт опубликован" banner over a deploy the user just cancelled. liveStatus
  // reads 'success' only for an actual `type:'complete'` event, so gate on it
  // explicitly instead of inferring success from "the stream is done".
  const succeeded = isLive
    ? isComplete && !sseError && liveStatus === 'success'
    : (deployment?.status ?? '') === 'success';
  // M3: a cancelled deploy had no closing affordance at all — the log just
  // stopped mid-scroll with nothing pointing back to the project. Mirrors
  // `succeeded` above, same live/historical split, neutral styling instead
  // of the success green.
  const wasCancelled = isLive
    ? isComplete && !sseError && liveStatus === 'cancelled'
    : (deployment?.status ?? '') === 'cancelled';
  // Task 5: the failure case had no sticky-bottom banner at all — a live
  // failure just left the log sitting there with no closing affordance
  // (mirrors `succeeded`/`wasCancelled` above, same live/historical split).
  const failed = isLive
    ? isComplete && !sseError && liveStatus === 'failed'
    : (deployment?.status ?? '') === 'failed';
  const displaySha = deployment?.commitSha;
  const displayCommitMsg = deployment?.commitMsg;
  const displayDuration = deployment?.durationMs;
  const displayTriggeredBy = deployment?.triggeredBy;

  // Общий таймер шапки (Task 5): тикает, пока идёт стрим, от первой
  // сохранённой/полученной метки времени — единственная точка отсчёта,
  // доступная и на `deploys/current` (там `deployment` не грузится вовсе).
  // Как только деплой завершается, застывает на серверной `durationMs`,
  // если она уже известна — та точнее клиентской оценки.
  //
  // Обе метки обязаны быть СЕРВЕРНЫМИ: и старт, и якорь. Поэтому фолбэк старта
  // — первое SSE-событие, а не `logs[0]`: разобранному историческому логу
  // `parseHistoricalLogs` проставляет браузерное время, и таймер снова начал бы
  // мерить расхождение часов вместо длительности деплоя (`@/lib/deploy-timer`).
  const serverNowIso = latestServerTimestamp(events);
  const timerStartIso = deployment?.startedAt ?? firstServerTimestamp(events);
  const liveElapsedMs = useElapsedTimer(timerStartIso, isStreaming, serverNowIso);
  const headerDurationMs = displayDuration ?? liveElapsedMs;

  // «Открыть сайт» в плашке успеха переиспользует тот же хук, что и карточка
  // «Продакшн» на странице проекта (Task 4) — тот же расчёт «основного»
  // домена, без дублирования и без нового запроса сверх уже закэшированного.
  const { primary: primaryDomain } = useProjectPrimaryDomain(projectId ?? '');

  // «Повторить деплой» — тот же `useRebuildDeploy`, что уже используют шапка
  // проекта и env-баннер («Пересобрать»): force-пересборка конкретного
  // коммита. На `deploys/current` `deployment` не грузится, так что
  // fallback — sha из уже загруженного `currentDeployments` (та же строка,
  // что резолвит `effectiveDeployId` выше; `commitSha` в ней не меняется
  // после создания, так что её неполный поллинг этому не мешает).
  const retrySha = displaySha ?? currentDeployments?.items[0]?.commitSha;
  const { rebuild: retryDeploy, isPending: retryPending } = useRebuildDeploy(projectId, retrySha, {
    // Minor 11 (финальное ревью поставки 1): дефолтный текст хука
    // («Пересобрать текущий коммит заново?») — про пересборку из шапки
    // проекта, а не про повтор конкретного (обычно упавшего) деплоя.
    confirmTitle: t('projectsConsoleRetryTitle'),
    confirmDescription: t('projectsConsoleRetryDescription'),
    confirmLabel: t('projectsConsoleRetryConfirm'),
    successMessage: t('projectsConsoleRetryStarted'),
  });

  /* --- Cancel button (Task 5, deploy cancellation) --- */
  const [cancelRequested, setCancelRequested] = useState(false);
  const [cancelTooLate, setCancelTooLate] = useState(false);
  useEffect(() => {
    setCancelRequested(false);
    setCancelTooLate(false);
  }, [effectiveDeployId]);

  const cancelMutation = useMutation({
    mutationFn: () => cancelDeployment(projectId!, effectiveDeployId!),
    onSuccess: () => {
      // Both 200 {cancelled:true} (queued) and 202 {cancelling:true} (running)
      // resolve asynchronously from here — the queued case still needs the
      // poll/SSE to catch up, the running case needs the pipeline to actually
      // unwind. Either way stay disabled until a terminal status arrives.
      setCancelRequested(true);
    },
    onError: (err: Error & { code?: string }) => {
      // Only TOO_LATE hides the button for good: that answer is final — the
      // deploy is past the point of no return and will run to completion, so
      // offering the action again would be a lie. NOT_RUNNING is deliberately
      // NOT sticky: it means the panel isn't running this deploy (a guest
      // deploy, or a row orphaned by a panel restart), and the status
      // poll/SSE is what reconciles the button — a toast, nothing more.
      if (err.code === 'TOO_LATE') setCancelTooLate(true);
      toast.error(mutationErrorText(err, t('projectsConsoleCancelFailed')));
    },
  });

  // QA F-5: было `window.confirm('Отменить деплой?')` — алерт браузера вместо
  // диалога панели. Текст сохранён, поведение тоже: отказ (и закрытие) просто
  // ничего не делают. `requireTyping` не нужен — отмена обратима, деплой можно
  // запустить снова (ConfirmDialog, AUDIT T3.6).
  async function handleCancelClick() {
    if (!projectId || !effectiveDeployId) return;
    const confirmed = await confirmAction({
      title: t('projectsConsoleCancelTitle'),
      description: t('projectsConsoleCancelDescription'),
      confirmText: t('projectsConsoleCancelConfirm'),
    });
    if (!confirmed) return;
    cancelMutation.mutate();
  }

  const cancelPending = cancelMutation.isPending || cancelRequested;
  const canCancelNow = !!effectiveDeployId && canCancel(displayStatus, steps);
  // Force-hide once the deploy actually reaches a terminal status, even while
  // `cancelPending` is still true (the request landed, but the terminal event
  // itself is what proves it, not our local flag).
  const showCancelButton =
    !cancelTooLate && !TERMINAL_STATUSES.has(displayStatus) && (canCancelNow || cancelPending);

  /* --- Loading state --- */
  if (!isCurrent && isLoading) {
    return (
      <div className="flex h-full flex-col gap-4 p-6">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col gap-5 p-6">
      {/* --- Header --- */}
      <div className="flex flex-col gap-3">
        <Link
          to={`/projects/${projectId}`}
          className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeft className="size-4" />
          {t('projectsConsoleBackToProject')}
        </Link>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <Terminal className="size-5 text-muted-foreground" />
            <h1 className="text-xl font-semibold tracking-tight text-foreground">
              {/* Не `slice(0, 8)`: id вида `dep-atlas-23` обрезался до
                  «dep-atla» и выглядел как сломанная строка. Идентификатор
                  короткий — показываем целиком. */}
              {isCurrent
                ? t('projectsConsoleLiveDeploy')
                : ru.projectsConsoleDeployTitle(deployId ?? '')}
            </h1>
          </div>

          <StatusBadge status={displayStatus} />

          {displaySha && (
            <Badge
              variant="outline"
              className="gap-1 border-border font-mono text-xs text-muted-foreground"
            >
              <GitCommitHorizontal className="size-4" />
              {shortSha(displaySha)}
            </Badge>
          )}

          {displayTriggeredBy && (
            <Badge variant="outline" className="border-border text-xs text-muted-foreground">
              {displayTriggeredBy}
            </Badge>
          )}

          {headerDurationMs != null && (
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              <Clock className="size-4" />
              {formatDuration(headerDurationMs)}
            </span>
          )}

          {deployment?.startedAt && (
            <span className="text-xs text-muted-foreground/70">
              {formatRelativeTime(deployment.startedAt)}
            </span>
          )}

          {showCancelButton && (
            <Button
              variant="outline"
              size="sm"
              disabled={cancelPending}
              onClick={handleCancelClick}
              // Отмена деплоя — разрушающее ДЕЙСТВИЕ, отсюда `--destructive-text`,
              // а не шкала статусов. Палитра здесь была прямой ошибкой в светлой
              // теме: `text-red-400` (#f87171) на белой карточке даёт ~2.5:1.
              className="ml-auto gap-1.5 border-destructive-text/30 text-destructive-text hover:border-destructive-text/50 hover:bg-destructive-text/10 hover:text-destructive-text"
            >
              {cancelPending ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t('projectsConsoleCancelling')}
                </>
              ) : (
                t('projectsConsoleCancelConfirm')
              )}
            </Button>
          )}
        </div>

        {displayCommitMsg && (
          <p className="max-w-xl truncate text-sm text-muted-foreground">{displayCommitMsg}</p>
        )}
      </div>

      {/* --- SSE connection indicator (live) --- */}
      {isLive && (
        <div className="flex items-center gap-2 text-xs">
          {sseStatus === 'connecting' && (
            <>
              <Loader2 className="size-4 animate-spin text-status-building" />
              <span className="text-muted-foreground">{t('projectsConsoleConnecting')}</span>
            </>
          )}
          {sseStatus === 'connected' && !isComplete && (
            <>
              <span className="inline-block size-1.5 animate-pulse rounded-full bg-status-success" />
              <span className="text-muted-foreground">{t('projectsConsoleConnected')}</span>
            </>
          )}
          {sseStatus === 'error' && (
            <>
              {/* `--status-error` уже разный в двух темах (#dc2626 / #ef4444) —
                  ручная пара `red-700 dark:red-400` была ровно этим токеном,
                  выписанным вручную. */}
              <XCircle className="size-4 text-status-error" />
              <span className="text-status-error">{t('projectsConsoleDisconnected')}</span>
            </>
          )}
        </div>
      )}

      {sseError && (
        <div className="flex items-center gap-2 rounded-lg border border-status-error/20 bg-status-error/5 px-4 py-2.5 text-sm text-status-error">
          <XCircle className="size-4" />
          {sseError}
        </div>
      )}

      {/* --- Historical error banner --- */}
      {!isLive && deployment?.status === 'failed' && deployment.error && (
        <div className="flex items-center gap-2 rounded-lg border border-status-error/20 bg-status-error/5 px-4 py-2.5 text-sm text-status-error">
          <XCircle className="size-4" />
          {deployment.error}
        </div>
      )}

      {/* --- Pipeline progress --- */}
      {/* Pinned: the whole point of the strip is telling you where the deploy
          is, and it used to scroll off the top the moment the log grew. */}
      <div className="sticky top-0 z-20 -mx-1 rounded-lg border border-border bg-card/95 px-4 backdrop-blur supports-[backdrop-filter]:bg-card/80">
        <DeployProgress steps={steps} />
      </div>

      {/* --- Log cards (one per service, spec §3.3) --- */}
      {/* Each service gets its own fixed-height, internally-scrolling card
          instead of one flat log — the whole point (owner's пожелание):
          app + python-боты growing together used to push the page down and
          bury each other. A single-service deploy still renders exactly one
          card (its group's label is the project name). */}
      {/* `flex-1` (grow only, no `min-h-0`): when the cards are short
          (collapsed/few services) this fills the leftover vertical space so
          the sticky-bottom banner still sits flush at the true bottom
          instead of floating right under the last card. Cards manage their
          own internal scrolling, so nothing here needs to shrink. */}
      <div className="flex flex-1 flex-col gap-3">
        {displayGroups.map((group) => {
          const done = isGroupDone(group.service, isStreaming, serviceStepGroups);
          const status = groupCardStatus(group.hasError, done, isLive, displayStatus);
          const svc = group.service ? serviceByName.get(group.service) : undefined;
          return (
            <ServiceLogCard
              key={group.service ?? '__default__'}
              title={group.label}
              typeLabel={svc ? SERVICE_RUNTIME_LABELS[svc.runtime] : undefined}
              lines={group.lines}
              status={status}
              isStreaming={isStreaming}
              durationMs={group.durationMs}
            />
          );
        })}
      </div>

      {/* --- Completion banner (pinned to the BOTTOM) --- */}
      {/* The eye ends at the last log line when a deploy finishes; a top banner
          forced a scroll back up to find the way onward. Sticky-bottom keeps
          "Открыть сайт"/"К проекту→" right where the reader is. */}
      {succeeded && (
        <div className="sticky bottom-0 z-20 space-y-2.5 rounded-lg border border-status-success/20 bg-status-success/10 px-4 py-3 backdrop-blur supports-[backdrop-filter]:bg-status-success/5">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-status-success">
            <span className="flex items-center gap-2 font-medium">
              <CheckCircle2 className="size-4" />
              {t('projectsConsoleSucceeded')}
            </span>
            <div className="ml-auto flex items-center gap-4">
              {primaryDomain && (
                <a
                  href={`https://${primaryDomain}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 underline underline-offset-4"
                >
                  <ExternalLink className="size-4" />
                  {t('projectsOpenSite')}
                </a>
              )}
              <Link to={`/projects/${projectId}`} className="underline underline-offset-4">
                {t('projectsConsoleToProject')}
              </Link>
            </div>
          </div>
          {projectId && <ProjectAddressLinks projectId={projectId} />}
        </div>
      )}

      {failed && (
        <div className="sticky bottom-0 z-20 space-y-2.5 rounded-lg border border-status-error/20 bg-status-error/10 px-4 py-3 backdrop-blur supports-[backdrop-filter]:bg-status-error/5">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-status-error">
            <span className="flex items-center gap-2 font-medium">
              <XCircle className="size-4" />
              {t('projectsConsoleFailed')}
            </span>
            <div className="ml-auto flex items-center gap-3">
              <Button
                variant="outline"
                size="sm"
                disabled={!retrySha || retryPending}
                onClick={retryDeploy}
                // Тон берётся у баннера, в котором кнопка стоит: это не
                // разрушающее действие, а призыв внутри сообщения об упавшем
                // деплое — то есть шкала СОСТОЯНИЙ.
                className="gap-1.5 border-status-error/30 text-status-error hover:border-status-error/50 hover:bg-status-error/10 hover:text-status-error"
              >
                {retryPending ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <RotateCw className="size-4" />
                )}
                {t('projectsConsoleRetryButton')}
              </Button>
              <Link to={`/projects/${projectId}`} className="underline underline-offset-4">
                {t('projectsConsoleToProject')}
              </Link>
            </div>
          </div>
        </div>
      )}

      {wasCancelled && (
        <div className="sticky bottom-0 z-20 space-y-2.5 rounded-lg border border-border bg-secondary/40 px-4 py-3 backdrop-blur supports-[backdrop-filter]:bg-secondary/30">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
            <span className="flex items-center gap-2 font-medium">
              <Ban className="size-4" />
              {t('projectsConsoleCancelled')}
            </span>
            <Link to={`/projects/${projectId}`} className="ml-auto underline underline-offset-4">
              {t('projectsConsoleToProject')}
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
