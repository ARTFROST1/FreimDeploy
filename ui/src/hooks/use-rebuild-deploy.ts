import { useNavigate } from 'react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { mutationErrorText } from '@/lib/mutation-error';
import { triggerDeploy } from '@/api/deploys';
import { confirmAction } from '@/components/confirm-dialog';

/**
 * «Пересобрать» — full rebuild of the CURRENT commit, bypassing the
 * same-SHA build-skip optimization
 * (server/src/pipeline/deploy-pipeline.ts: `currentSha === sha && !force`
 * skips the build entirely). Passing `force: true` together with the
 * project's own `currentSha` — not omitting `sha` the way "Задеплоить
 * последний" does — guarantees the exact commit already live gets rebuilt,
 * not whatever happens to be newest on the remote. That's what makes a
 * changed env var (build-exposed ones especially) actually take effect.
 *
 * Shared between the header button (`project-layout.tsx`) and the
 * env-stale banner (`project-env.tsx`) so both trigger identically and land
 * on the same live deploy console (QA F-41: navigate straight to the
 * returned deployment id, not "current active").
 */
interface UseRebuildDeployOptions {
  /** Заголовок confirm-диалога перед мутацией. По умолчанию — про пересборку. */
  confirmTitle?: string;
  /** Пояснение под заголовком: что именно произойдёт. */
  confirmDescription?: string;
  /** Надпись на кнопке подтверждения. По умолчанию — «Пересобрать». */
  confirmLabel?: string;
  /** Тост при успехе. По умолчанию — «Пересборка запущена». */
  successMessage?: string;
}

export function useRebuildDeploy(
  projectId: string | undefined,
  currentSha: string | null | undefined,
  options: UseRebuildDeployOptions = {},
) {
  const {
    confirmTitle = 'Пересобрать текущий коммит заново?',
    confirmDescription = 'Проект соберётся заново из того же коммита — без пропуска сборки, поэтому изменённые переменные окружения вступят в силу.',
    confirmLabel = 'Пересобрать',
    successMessage = 'Пересборка запущена',
  } = options;
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const mutation = useMutation({
    mutationFn: () => triggerDeploy(projectId!, { sha: currentSha ?? undefined, force: true }),
    onSuccess: (deploymentId) => {
      toast.success(successMessage);
      queryClient.invalidateQueries({ queryKey: ['project', projectId] });
      queryClient.invalidateQueries({ queryKey: ['deployments', projectId] });
      navigate(`/projects/${projectId}/deploys/${deploymentId ?? 'current'}`);
    },
    onError: (err) => toast.error(mutationErrorText(err, 'Не удалось запустить пересборку')),
  });

  const rebuild = async () => {
    // Defense in depth (env-redeploy Task 4 fix round 1, F7): every caller
    // today already disables its button when either is missing, but the
    // invariant — nothing to rebuild without a project id or a commit
    // that's actually been deployed — belongs to the hook, not to each
    // caller re-deriving it.
    if (!projectId || !currentSha) return;
    // QA F-5: было `window.confirm` — алерт браузера посреди панели. Диалог
    // тот же, что у остальных подтверждений; отказ и закрытие дают `false`,
    // то есть по-прежнему просто ничего не делают.
    const confirmed = await confirmAction({
      title: confirmTitle,
      description: confirmDescription,
      confirmText: confirmLabel,
    });
    if (!confirmed) return;
    mutation.mutate();
  };

  return { rebuild, isPending: mutation.isPending };
}
