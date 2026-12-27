import { useQuery } from '@tanstack/react-query';
import type { CurrentUser } from '@fd/shared';
import { checkAuth } from '@/api/auth';

/**
 * Who is logged in (task П4).
 *
 * Shares the `['auth', 'me']` key with everything else that needs the caller,
 * so the panel asks once per stale window rather than once per component. The
 * same endpoint refreshes the session's idle timer, which is why it is polled
 * at all rather than read once at mount.
 */
export function useCurrentUser() {
  const query = useQuery({
    queryKey: ['auth', 'me'],
    queryFn: () => checkAuth(),
    staleTime: 60_000,
    // A 401 here means the session died; AuthGuard owns the redirect, so there
    // is nothing to gain from retrying.
    retry: false,
  });

  return {
    user: (query.data?.user ?? null) as CurrentUser | null,
    isLoading: query.isLoading,
    // Ревью task-6, IMPORTANT-1 (welcome-github.tsx): экран, который решает
    // между «только владелец» и остальными ветками по этому пользователю,
    // должен уметь отличить «ещё грузится» и «запрос упал» от «пользователя
    // нет» — иначе он на долю секунды красит владельца в «только владелец».
    isError: query.isError,
  };
}
