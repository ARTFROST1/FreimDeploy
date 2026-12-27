import { useNavigate } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  LayoutDashboard,
  Server,
  PanelsTopLeft,
  Settings,
  ShieldCheck,
  DatabaseBackup,
  Users,
  Info,
  Plus,
  Rocket,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@fd/uikit';
import type { Permission } from '@fd/shared';
import { fetchProjects } from '@/api/projects';
import type { ServerWithCount } from '@/api/servers';
import { useTriggerDeploy } from '@/hooks/use-trigger-deploy';
import { useCurrentUser } from '@/hooks/use-current-user';
import { can } from '@/lib/permissions';
import { POLLING_INTERVALS } from '@/lib/constants';
import { SiteFavicon } from './site-favicon';
import { ru, t } from '@/i18n';

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

interface SectionDef {
  to: string;
  label: string;
  icon: LucideIcon;
  /** Гейт — тот же серверный `manage_users`, что и у вкладки `settings-layout.tsx`;
   * без него ⌘K предлагал «Аккаунты» всем ролям, включая тех, кому вкладка
   * скрыта, и оператор бился в 403 (финальное ревью). */
  permission?: Permission;
}

/**
 * Разделы: три пункта верхнего уровня + ВСЕ вкладки настроек. Палитра
 * сверяется со вкладками `settings-layout.tsx`, а не с сайдбаром (там один
 * пункт) — замок `settings-wiring.test.ts`.
 */
const SECTIONS: SectionDef[] = [
  { to: '/', label: t('componentsNavOverview'), icon: LayoutDashboard },
  { to: '/servers', label: t('componentsNavServers'), icon: Server },
  { to: '/cms', label: t('componentsNavCms'), icon: PanelsTopLeft },
  { to: '/account', label: t('componentsNavMyAccount'), icon: Users },
  { to: '/settings', label: t('componentsNavPlatform'), icon: Settings },
  {
    to: '/settings/security',
    label: t('componentsNavSecurity'),
    icon: ShieldCheck,
    permission: 'manage_settings',
  },
  { to: '/settings/backups', label: t('componentsNavBackups'), icon: DatabaseBackup },
  { to: '/settings/about', label: t('componentsNavAbout'), icon: Info },
];

/**
 * ⌘K-палитра (§2.3): только навигация по уже загруженным react-query
 * данным, никаких новых запросов. Проекты — тот же queryKey/поллинг, что
 * держит сайдбар (react-query дедуплицирует, второго запроса не будет).
 * Серверы читаются снапшотом из кэша ('servers') — эта секция заполнена
 * только если владелец уже открывал /servers в этой сессии; специально не
 * подписываемся через useQuery, чтобы не завести самостоятельный запрос,
 * если он там ещё не лежит.
 */
export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user } = useCurrentUser();
  const sections = SECTIONS.filter(
    (section) => !section.permission || can(user, section.permission),
  );

  const { data: projects } = useQuery({
    queryKey: ['projects'],
    queryFn: fetchProjects,
    refetchInterval: POLLING_INTERVALS.projects,
  });

  const servers = queryClient.getQueryData<ServerWithCount[]>(['servers']) ?? [];

  function go(path: string) {
    onOpenChange(false);
    navigate(path);
  }

  // I7 (final review): спека §2.3 обещала «Новый деплой <проект>» в палитре —
  // волна унесла с Обзора и кнопку из строки списка, и это действие. Та же
  // мутация, что использует шапка проекта/строка Обзора — теперь общий хук
  // `useTriggerDeploy` (Task 1 поставки 2: дедуп, было продублировано байт-в-
  // байт в этом файле и в `project-row.tsx`).
  const deployMutation = useTriggerDeploy();

  function handleDeploy(projectId: string) {
    onOpenChange(false);
    deployMutation.mutate(projectId);
  }

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange}>
      <CommandInput placeholder={t('componentsPaletteSearchPlaceholder')} />
      <CommandList>
        <CommandEmpty>{t('componentsNothingFound')}</CommandEmpty>

        {projects && projects.length > 0 && (
          <CommandGroup heading={t('componentsPaletteGroupProjects')}>
            {projects.map((project) => (
              <CommandItem
                key={project.id}
                value={`project ${project.name} ${project.domain ?? ''}`}
                onSelect={() => go(`/projects/${project.id}`)}
              >
                <SiteFavicon name={project.name} projectId={project.id} size={16} />
                <span className="truncate">{project.name}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}

        {servers.length > 0 && (
          <CommandGroup heading={t('componentsPaletteGroupServers')}>
            {servers.map((server) => (
              <CommandItem
                key={server.id}
                value={`server ${server.name} ${server.host}`}
                onSelect={() => go(`/servers/${server.id}`)}
              >
                <Server className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="truncate">{server.name}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}

        <CommandGroup heading={t('componentsPaletteGroupSections')}>
          {sections.map((section) => (
            <CommandItem
              key={section.to}
              value={`section ${section.label}`}
              onSelect={() => go(section.to)}
            >
              <section.icon className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span>{section.label}</span>
            </CommandItem>
          ))}
        </CommandGroup>

        <CommandGroup heading={t('componentsPaletteGroupActions')}>
          <CommandItem value="action новый проект" onSelect={() => go('/projects/new')}>
            <Plus className="h-4 w-4 shrink-0 text-muted-foreground" />
            <span>{t('componentsNewProject')}</span>
          </CommandItem>
          {projects?.map((project) => (
            <CommandItem
              key={`deploy-${project.id}`}
              value={`action deploy деплой ${project.name}`}
              onSelect={() => handleDeploy(project.id)}
            >
              <Rocket className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span>{ru.componentsPaletteDeploy(project.name)}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
