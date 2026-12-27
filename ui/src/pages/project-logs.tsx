import { useMemo, useState } from 'react';
import { useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Hammer, Terminal, Globe, Server } from 'lucide-react';
import {
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '@fd/uikit';

import { fetchProject } from '@/api/projects';
import { fetchDeployment, fetchDeployments } from '@/api/deploys';
import { LogViewer, LogViewerSkeleton } from '@/components/log-viewer';
import { DeployLog, type LogLine } from '@/components/deploy-log';
import { TrafficCard } from '@/components/traffic-card';
import { deployLogLinesFor, type LogSource } from '@/lib/deploy-log-sources';
import { formatRelativeTime, shortSha } from '@/lib/format';
import { t } from '@/i18n';

/**
 * Вкладка «Логи» проекта (§3.38б).
 *
 * Была одна лента — `journalctl` юнита. Вопрос «что случилось в 15:42»
 * отвечался ей плохо: журнал юнита ничего не знает про сборку, а всё, что
 * делала сама панель (юниты, права, домены), не видно вообще нигде, кроме
 * лога конкретного деплоя, до которого надо ещё догадаться дойти.
 *
 * Источников на самом деле четыре, и три из них уже есть в базе:
 *
 *  - **Сборка** — вывод install/build из `deployment_logs` выбранного деплоя;
 *  - **Приложение** — `journalctl` юнита (`GET /api/system/logs/:serviceName`),
 *    плюс хвост журнала, который пайплайн сам кладёт в лог при провале
 *    health-check (§3.38а);
 *  - **Платформа** — собственные строки панели из того же лога деплоя;
 *  - **Доступ** — Caddy.
 *
 * Разбор ленты по источникам — `ui/src/lib/deploy-log-sources.ts` (чистый, с
 * тестами). Фильтр по времени — выбор деплоя: список подписан временем и
 * коммитом, поэтому «что случилось в 15:42» это один клик.
 *
 * Вкладка «Доступ» честно говорит, чего у панели нет. Сырых строк
 * access-лога она не хранит: `traffic-service.ts` читает их на сервере раз в
 * сутки и складывает в `traffic_stats` уже агрегатом. Показать пустой
 * терминал и промолчать было бы хуже — читатель решил бы, что запросов не
 * было.
 */

type LogTab = 'build' | 'app' | 'access' | 'platform';

/** Сколько последних деплоев предлагать в выборе. */
const DEPLOY_CHOICES = 20;

function toLines(lines: string[]): LogLine[] {
  // У сохранённого лога нет построчных меток времени (`appendDeployLog` хранит
  // только текст), поэтому здесь то же соглашение, что и в консоли деплоя:
  // одна метка на всё, чтобы столбец не врал про «когда именно».
  const timestamp = new Date().toISOString();
  return lines.map((message) => ({ message, timestamp, type: 'log' as const }));
}

/**
 * Пустая панель терминала — ЗАКОННОЕ исключение из правила «только токены».
 *
 * Она занимает ровно то место, где иначе стоял бы `DeployLog`/`LogViewer`, а
 * те — фиксированно тёмная поверхность в обеих темах (`bg-zinc-950` в
 * `ui/src/components/deploy-log.tsx` и `log-viewer.tsx`, решение зафиксировано
 * там комментарием). Перевод этой заглушки на `bg-card` дал бы в светлой теме
 * белый прямоугольник рядом с чёрным терминалом соседней вкладки — то есть
 * разъехалось бы именно то, ради чего правило и существует. Разметка здесь
 * намеренно совпадает с `log-viewer.tsx` посимвольно: пустая панель обязана
 * быть неотличима от терминала, в котором просто нет строк.
 */
function EmptyPane({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex h-full min-h-[400px] flex-col items-center justify-center gap-2 rounded-lg border border-border bg-zinc-950 text-center">
      <Terminal className="h-8 w-8 text-zinc-600" />
      <p className="text-sm font-medium text-zinc-300">{title}</p>
      <p className="max-w-md text-xs text-zinc-500">{description}</p>
    </div>
  );
}

export default function ProjectLogsPage() {
  const { id } = useParams<{ id: string }>();
  const [tab, setTab] = useState<LogTab>('app');
  const [pickedDeployId, setPickedDeployId] = useState<string | null>(null);

  const { data: project, isLoading } = useQuery({
    queryKey: ['project', id],
    queryFn: () => fetchProject(id!),
    enabled: !!id,
  });

  // Тот же ключ, что у страницы деплоев, — список переиспользуется из кэша.
  const { data: deploys } = useQuery({
    queryKey: ['deployments', id, 1, DEPLOY_CHOICES],
    queryFn: () => fetchDeployments(id!, 1, DEPLOY_CHOICES),
    enabled: !!id,
  });

  const items = useMemo(() => deploys?.items ?? [], [deploys]);
  const selectedDeployId = pickedDeployId ?? items[0]?.id;

  const { data: deployment } = useQuery({
    queryKey: ['deployment', id, selectedDeployId],
    queryFn: () => fetchDeployment(id!, selectedDeployId!),
    enabled: !!id && !!selectedDeployId,
  });

  const buildLines = useMemo(
    () => deployLogLinesFor(deployment?.logs, 'build'),
    [deployment?.logs],
  );
  const platformLines = useMemo(
    () => deployLogLinesFor(deployment?.logs, 'platform'),
    [deployment?.logs],
  );
  const appFromDeploy = useMemo(
    () => deployLogLinesFor(deployment?.logs, 'app'),
    [deployment?.logs],
  );

  // Только node-проект держит процесс. У статики файлы отдаёт Caddy — юнита
  // нет, и опрос journalctl рисовал отказ, перерисовывающий сам себя.
  const hasRuntime = project?.kind === 'node';

  if (!project || isLoading) {
    return <LogViewerSkeleton />;
  }

  const deploySelect = (
    <Select
      value={selectedDeployId ?? ''}
      onValueChange={(v) => setPickedDeployId(v)}
      disabled={items.length === 0}
    >
      <SelectTrigger className="h-8 w-72 text-xs">
        <SelectValue placeholder={t('projectsLogsNoDeploys')} />
      </SelectTrigger>
      <SelectContent>
        {items.map((d) => (
          <SelectItem key={d.id} value={d.id}>
            {formatRelativeTime(d.startedAt ?? d.createdAt)} · {shortSha(d.commitSha)} · {d.status}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  function deployPane(source: LogSource, lines: string[], emptyDescription: string) {
    if (items.length === 0) {
      return (
        <EmptyPane
          title={t('projectsLogsNoDeploys')}
          description={t('projectsLogsNoDeploysHint')}
        />
      );
    }
    if (lines.length === 0) {
      return <EmptyPane title={t('projectsLogsNoLines')} description={emptyDescription} />;
    }
    return (
      <DeployLog
        key={`${source}-${selectedDeployId}`}
        lines={toLines(lines)}
        isStreaming={false}
        heightClassName="h-[60vh]"
      />
    );
  }

  return (
    <Tabs value={tab} onValueChange={(v) => setTab(v as LogTab)} className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabsList>
          <TabsTrigger value="build" className="gap-1.5">
            <Hammer className="h-3.5 w-3.5" />
            {t('projectsLogsTabBuild')}
          </TabsTrigger>
          <TabsTrigger value="app" className="gap-1.5">
            <Terminal className="h-3.5 w-3.5" />
            {t('projectsLogsTabApp')}
          </TabsTrigger>
          <TabsTrigger value="access" className="gap-1.5">
            <Globe className="h-3.5 w-3.5" />
            {t('projectsLogsTabAccess')}
          </TabsTrigger>
          <TabsTrigger value="platform" className="gap-1.5">
            <Server className="h-3.5 w-3.5" />
            {t('projectsLogsTabPlatform')}
          </TabsTrigger>
        </TabsList>

        {(tab === 'build' || tab === 'platform') && deploySelect}
      </div>

      <TabsContent value="build" className="mt-4 flex-1">
        {deployPane('build', buildLines, t('projectsLogsBuildEmpty'))}
      </TabsContent>

      <TabsContent value="app" className="mt-4 flex-1">
        <div className="flex h-full flex-col gap-4">
          {/* Хвост журнала, пойманный пайплайном в момент провала (§3.38а),
              живёт в логе ДЕПЛОЯ, а не в journalctl: к моменту, когда владелец
              откроет эту вкладку, откат уже перезапустил прошлый релиз, и в
              живом журнале этих строк нет. Поэтому они показываются здесь
              отдельным блоком, над живой лентой. */}
          {appFromDeploy.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">{t('projectsLogsAppFromDeploy')}</p>
              <DeployLog
                lines={toLines(appFromDeploy)}
                isStreaming={false}
                heightClassName="h-[22vh]"
              />
            </div>
          )}
          <div className="min-h-[400px] flex-1">
            <LogViewer
              serviceName={project.serviceName}
              hasRuntime={hasRuntime}
              noRuntimeTitle={t('projectsLogsStaticNoProcess')}
              noRuntimeDescription={t('projectsLogsStaticNoProcessHint')}
            />
          </div>
        </div>
      </TabsContent>

      <TabsContent value="access" className="mt-4 flex-1">
        <div className="space-y-4">
          <TrafficCard projectId={project.id} />
          {/* Путь `/var/log/caddy/` — имя на диске клиента, а не подпись:
              остаётся в разметке, в словарь уехала проза вокруг него. */}
          <p className="max-w-2xl text-xs text-muted-foreground">
            {t('projectsLogsAccessNotePrefix')} <code className="font-mono">/var/log/caddy/</code>
            {t('projectsLogsAccessNoteSuffix')}
          </p>
        </div>
      </TabsContent>

      <TabsContent value="platform" className="mt-4 flex-1">
        {deployPane('platform', platformLines, t('projectsLogsPlatformEmpty'))}
      </TabsContent>
    </Tabs>
  );
}
