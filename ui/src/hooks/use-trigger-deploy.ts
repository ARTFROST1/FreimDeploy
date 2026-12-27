import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { mutationErrorText } from '@/lib/mutation-error';
import { triggerDeploy } from '@/api/deploys';

/**
 * Задеплоить проект «как есть» (без `sha` — сервер сам резолвит последний
 * коммит текущей ветки) и перейти на страницу живого деплоя.
 *
 * Раньше это была одна и та же мутация, продублированная байт-в-байт в
 * `project-row.tsx` (кнопка «Задеплоить» в строке Обзора) и
 * `command-palette.tsx` (действие «Деплой <проект>» в ⌘K, I7 финального
 * ревью поставки 1) — re-review поставки 1 отметил дубль как мелкий долг.
 * Обе точки входа теперь берут её отсюда; поведение (инвалидации,
 * тосты, переход на `/projects/:id/deploys/:deployId`) не менялось.
 */
export function useTriggerDeploy() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (projectId: string) => triggerDeploy(projectId),
    onSuccess: (deploymentId, projectId) => {
      toast.success('Деплой запущен');
      queryClient.invalidateQueries({ queryKey: ['project', projectId] });
      queryClient.invalidateQueries({ queryKey: ['deployments', projectId] });
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      navigate(`/projects/${projectId}/deploys/${deploymentId ?? 'current'}`);
    },
    onError: (err) => toast.error(mutationErrorText(err, 'Не удалось запустить деплой')),
  });
}
