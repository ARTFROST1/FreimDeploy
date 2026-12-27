import { Navigate, useLocation } from 'react-router';

import { preserveSearch } from '@/lib/redirect-target';

/**
 * `<Navigate>` для старых адресов, у которых query несёт смысл. Единственный
 * потребитель сегодня — `/settings/github`: сервер возвращает браузер туда с
 * `?installed=1` / `?error=…` после колбэков GitHub App, и эти параметры
 * читает карточка GitHub на `/settings`.
 */
export function RedirectWithSearch({ to }: { to: string }) {
  const { search } = useLocation();
  return <Navigate to={preserveSearch(to, search)} replace />;
}
