import type { MouseEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { Loader2, Rocket } from 'lucide-react';
import type { Project } from '@fd/shared';
import { SiteFavicon } from '@/components/site-favicon';
import { StatusBadge } from '@/components/status-badge';
import { Button } from '@fd/uikit';
import { useDeployStatus } from '@/hooks/use-deploy-status';
import { useTriggerDeploy } from '@/hooks/use-trigger-deploy';
import { formatRelativeTime, shortSha } from '@/lib/format';
import { ru } from '@/i18n';

interface ProjectRowProps {
  project: Project;
}

/**
 * Строка в списке проектов Обзора (§3.1 дизайн-спеки): favicon, имя, домен +
 * короткий хеш коммита моно-муторным цветом, статус-бэйдж, относительное
 * время. Вся строка кликабельна — переход на страницу проекта. Статус берём
 * из уже существующего хука `useDeployStatus` (тот же, что раньше питал
 * бэйдж на карточке проекта — точнее, чем статичное поле списка, во время
 * деплоя опрашивает чаще).
 *
 * I7 (final review): старая `project-card.tsx` давала деплой в один клик
 * прямо из списка — редизайн потерял его безвозвратно (строка только
 * навигировала). Кнопка возвращает действие: та же мутация `triggerDeploy`,
 * что использует шапка проекта/карточка «Продакшн» (§3.2), с переходом на
 * страницу деплоя, чтобы владелец сразу видел живой лог.
 */
export function ProjectRow({ project }: ProjectRowProps) {
  const navigate = useNavigate();
  const { status } = useDeployStatus(project.id);

  const secondaryLine = project.domain ?? (project.port ? `:${project.port}` : '—');

  const deployMutation = useTriggerDeploy();

  function handleDeployClick(e: MouseEvent) {
    e.stopPropagation();
    deployMutation.mutate(project.id);
  }

  // Minor 8 (финальное ревью поставки 1): в старой карточке домен был
  // внешней ссылкой на сайт (со `stopPropagation`, чтобы не улетать на
  // страницу проекта) — редизайн сделал его просто текстом. Возвращаем
  // ссылку, не трогая формат строки для проектов без домена (порт/тире).
  function handleDomainClick(e: MouseEvent) {
    e.stopPropagation();
  }

  return (
    // I6 (финальное ревью поставки 3): строка была кликабельна только мышью
    // (`onClick` на `<tr>` без `tabIndex`/`role`/`onKeyDown`) — до волны
    // `project-card.tsx` заворачивала карточку в `<Link>`, что давало
    // клавиатуру и ⌘/средний клик бесплатно. Имя проекта теперь настоящий
    // `<Link>` со stretched-link оверлеем (растянут на всю строку через
    // `relative` на `<tr>`), `onClick` на `<tr>` остаётся мышиным удобством
    // (клик по любому месту строки, не только по имени).
    <tr
      className="relative cursor-pointer border-b border-border transition-colors last:border-0 hover:bg-muted/50"
      onClick={() => navigate(`/projects/${project.id}`)}
    >
      <td className="px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <SiteFavicon name={project.name} projectId={project.id} size={20} />
          <div className="min-w-0">
            <Link
              to={`/projects/${project.id}`}
              className="block truncate font-medium hover:underline"
            >
              <span className="absolute inset-0" aria-hidden="true" />
              {project.name}
            </Link>
            <p className="truncate font-mono text-xs text-muted-foreground">
              {project.domain ? (
                <a
                  href={`https://${project.domain}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={handleDomainClick}
                  className="relative z-10 hover:text-foreground hover:underline"
                >
                  {project.domain}
                </a>
              ) : (
                secondaryLine
              )}
              {project.currentSha ? ` · ${shortSha(project.currentSha)}` : ''}
            </p>
          </div>
        </div>
      </td>
      <td className="px-4 py-3">
        <StatusBadge status={status} />
      </td>
      <td className="hidden px-4 py-3 text-right text-xs text-muted-foreground sm:table-cell">
        {formatRelativeTime(project.updatedAt)}
      </td>
      <td className="px-2 py-3 text-right">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="relative z-10"
          disabled={deployMutation.isPending}
          onClick={handleDeployClick}
          aria-label={ru.componentsProjectRowDeployAria(project.name)}
        >
          {deployMutation.isPending ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <Rocket className="size-4" />
          )}
        </Button>
      </td>
    </tr>
  );
}
