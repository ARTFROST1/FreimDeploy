import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router';
import { useQuery } from '@tanstack/react-query';

import { fetchGithubAppStatus } from '@/api/github-app';
import { useCurrentUser } from '@/hooks/use-current-user';
import { can } from '@/lib/permissions';
import { onboardingRedirect } from '@/lib/github-onboarding';

/**
 * Гейт первого запуска (дизайн-спека 2026-09-06, §5). Оборачивает РОВНО два
 * маршрута в `router.tsx` — `/` и `projects/new` — а не весь `AppLayout`:
 * владелец, чей DNS сломан, обязан доходить до настроек/серверов, чтобы
 * поправить домен, и онбординг не должен запирать этот путь.
 *
 * Пока статус GitHub App ещё не загружен (`status?.onboarding === undefined`),
 * решение принимает `onboardingRedirect` — она сама возвращает `null` для
 * `undefined`, так что дети рендерятся без мерцания редиректа.
 */
export function FirstRunGate({ children }: { children: ReactNode }) {
  const { data: status } = useQuery({
    queryKey: ['github-app-status'],
    queryFn: fetchGithubAppStatus,
  });
  const { user } = useCurrentUser();
  const { pathname } = useLocation();

  const to = onboardingRedirect({
    onboarding: status?.onboarding,
    canManage: can(user, 'manage_settings'),
    pathname,
  });

  if (to) return <Navigate to={to} replace />;
  return <>{children}</>;
}
