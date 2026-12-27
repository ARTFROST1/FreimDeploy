import { NavLink } from 'react-router';
import type { Project } from '@fd/shared';
import { cn } from '@/lib/utils';
import { STATUS_COLORS } from '@/lib/constants';
import { useDeployStatus } from '@/hooks/use-deploy-status';
import { SiteFavicon } from './site-favicon';
import { ru } from '@/i18n';

interface SidebarProjectItemProps {
  project: Project;
  isActive: boolean;
  collapsed?: boolean;
  onClick?: () => void;
}

export default function SidebarProjectItem({
  project,
  isActive,
  collapsed,
  onClick,
}: SidebarProjectItemProps) {
  const { status, isDeploying } = useDeployStatus(project.id);
  const dotColor = STATUS_COLORS[status as keyof typeof STATUS_COLORS] ?? 'bg-status-idle';

  return (
    <NavLink
      to={`/projects/${project.id}`}
      onClick={onClick}
      className={cn(
        'group flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm transition-colors',
        isActive
          ? 'bg-secondary font-medium text-accent-brand'
          : 'text-muted-foreground hover:bg-sidebar-accent/30 hover:text-sidebar-foreground',
        collapsed && 'justify-center px-0',
      )}
      title={collapsed ? project.name : undefined}
    >
      {collapsed ? (
        // Свёрнутый режим: имя проекта уходит в sr-only (ниже), видимого
        // текста рядом нет — значит аватар единственный различающий сигнал
        // между проектами. Поэтому `iconFallback={false}`: непрогрузившийся
        // favicon (в отличие от трёх других мест вызова SiteFavicon, где
        // рядом видно имя, и одинаковый Globe у всех проектов не проблема)
        // рисует ОДНУ букву, а не глобус — иначе несколько проектов подряд
        // без своей иконки превращаются в неразличимые кружки (ре-ревью
        // Task 6, раунд 2; измерение в task-6-report.md). Плюс точка
        // статуса overlay в углу — отдельный сигнал, не заменяет аватар.
        <span className="relative inline-flex shrink-0">
          <SiteFavicon name={project.name} projectId={project.id} size={16} iconFallback={false} />
          {/* Свёрнутый сайдбар: `SiteFavicon` целиком `aria-hidden`, видимого
              текста нет — значит имя проекта обязано приехать скрытой строкой,
              иначе у ссылки НЕТ доступного имени вовсе (title читает не
              каждый экранный диктор и никогда — переключатель ориентиров). */}
          <span className="sr-only">{project.name}</span>
          <span
            role="img"
            className={cn(
              'absolute -bottom-0.5 -right-0.5 h-1.5 w-1.5 rounded-full ring-1 ring-sidebar-background',
              dotColor,
              isDeploying && 'animate-pulse',
            )}
            aria-label={ru.componentsSidebarStatusAria(status)}
          />
        </span>
      ) : (
        <>
          <SiteFavicon name={project.name} projectId={project.id} size={16} />
          <span className="min-w-0 flex-1 truncate">{project.name}</span>
          {/* `role="img"` не косметика: у голого `<span>` роль `generic`, а ей
              ARIA ЗАПРЕЩАЕТ имя — `aria-label` на нём просто отбрасывается, и
              статус, у которого нет второго канала кроме цвета, не доезжал
              никуда. С ролью подпись становится частью имени ссылки. */}
          <span
            role="img"
            className={cn(
              'h-2 w-2 shrink-0 rounded-full',
              dotColor,
              isDeploying && 'animate-pulse',
            )}
            aria-label={ru.componentsSidebarStatusAria(status)}
          />
        </>
      )}
    </NavLink>
  );
}
