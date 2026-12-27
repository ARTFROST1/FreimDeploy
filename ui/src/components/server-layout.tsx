import { Outlet, NavLink, Link, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, AlertCircle, Laptop, Server as ServerIcon } from 'lucide-react';

import { fetchServer, type ServerDetails } from '@/api/servers';
import { ServerStatusBadge } from '@/components/server-helpers';
import { mutationErrorText } from '@/lib/mutation-error';
import { Alert, AlertTitle, AlertDescription, Separator, Skeleton } from '@fd/uikit';
import { cn } from '@/lib/utils';
import { t } from '@/i18n';

/**
 * Детальная страница сервера (спека 2026-09-06-panel-ia, §1 и §3.1).
 *
 * До 2026-09-06 её не было: `GET /api/servers/:id` отдавал сервер с его
 * проектами и публичным ключом, `fetchServer()` лежала в клиенте — и не звал
 * их никто, кроме заглушки витрины. Всё, что относилось к одному серверу,
 * висело диалогами на карточке в СПИСКЕ. Форма — та же, что у проекта
 * (`project-layout.tsx`): шапка + маршрутные вкладки + `<Outlet/>`.
 *
 * Вкладки «Бэкапы» здесь НЕТ (решение 5 спеки): у бэкапов один дом —
 * `/settings/backups`, per-server ось там — строка матрицы.
 */
export const SERVER_TABS = [
  { label: t('componentsServerTabOverview'), path: '' },
  { label: t('componentsServerTabDomains'), path: '/domains' },
  { label: t('componentsServerTabSettings'), path: '/settings' },
] as const;

/** Сервер под ключом `['server', id]` — общий для оболочки и всех вкладок. */
export function useServerContext(): {
  id: string;
  server: ServerDetails | undefined;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
} {
  const { id = '' } = useParams<{ id: string }>();
  const {
    data: server,
    isLoading,
    isError,
    error,
  } = useQuery({
    queryKey: ['server', id],
    queryFn: () => fetchServer(id),
    enabled: !!id,
  });
  return { id, server, isLoading, isError, error };
}

/**
 * Тот же вид ошибки, что `projectError` в `project-overview.tsx` — финальное
 * ревью: без ветки на `isError` `GET /api/servers/:id`, упавший после
 * удаления сервера (owner нажал «Назад»), оставлял TanStack v5 в состоянии
 * `isLoading=false, data=undefined`, и все три вкладки вешали вечный
 * скелетон вместо ошибки.
 */
export function ServerLoadError({ error }: { error: Error | null }) {
  return (
    <Alert variant="destructive">
      <AlertCircle className="h-4 w-4" />
      <AlertTitle>{t('componentsServerLoadFailed')}</AlertTitle>
      <AlertDescription>
        {mutationErrorText(error, t('componentsServerLoadFailed'))}
      </AlertDescription>
    </Alert>
  );
}

export default function ServerLayout() {
  const { id, server, isLoading, isError, error } = useServerContext();

  return (
    <div className="mx-auto w-full max-w-5xl p-6">
      <Link
        to="/servers"
        className="mb-3 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        {t('componentsServerBackToList')}
      </Link>

      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3">
          {server?.isLocal ? (
            <Laptop className="h-6 w-6 text-muted-foreground" />
          ) : (
            <ServerIcon className="h-6 w-6 text-muted-foreground" />
          )}
          <div className="min-w-0 space-y-1">
            {isLoading ? (
              <Skeleton className="h-7 w-48" />
            ) : (
              <h1 className="text-xl font-semibold text-foreground">
                {server?.name ?? t('componentsServerFallbackName')}
              </h1>
            )}
            {server && (
              <p className="font-mono text-xs text-muted-foreground">
                {server.sshUser}@{server.host}
                {server.sshPort !== 22 ? `:${server.sshPort}` : ''}
              </p>
            )}
          </div>
        </div>
        {server && <ServerStatusBadge status={server.status} />}
      </div>

      {isError ? (
        <div className="pt-6">
          <ServerLoadError error={error} />
        </div>
      ) : (
        <>
          <div className="mt-4 flex gap-1 overflow-x-auto">
            {SERVER_TABS.map((tab) => (
              <NavLink
                key={tab.path}
                to={`/servers/${id}${tab.path}`}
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
        </>
      )}
    </div>
  );
}
