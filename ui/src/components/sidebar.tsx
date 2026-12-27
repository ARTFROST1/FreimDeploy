import { NavLink, useLocation, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import type { LucideIcon } from 'lucide-react';
import {
  LayoutDashboard,
  Plus,
  Server,
  PanelsTopLeft,
  Settings,
  UserRound,
  PanelLeftClose,
  PanelLeftOpen,
  LogOut,
  X,
  Search,
  Moon,
  Sun,
  Monitor,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  useTheme,
  type Theme,
  Button,
  Separator,
  ScrollArea,
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  TooltipProvider,
} from '@fd/uikit';
import { BRAND_NAME } from '@fd/shared';
import { cn } from '@/lib/utils';
import { BrandMark } from '@/components/brand-mark';
import { fetchProjects } from '@/api/projects';
import { fetchSelfUpdateStatus, fetchSystemMetrics } from '@/api/system';
import { logout } from '@/api/auth';
import { POLLING_INTERVALS } from '@/lib/constants';
import SidebarProjectItem from './sidebar-project-item';
import type { SidebarMode } from '@/hooks/use-sidebar';
import { appPath } from '@/lib/base-path';
import { ru, t } from '@/i18n';

interface SidebarProps {
  mode: SidebarMode;
  isCollapsed: boolean;
  isOpen: boolean;
  onToggle: () => void;
  onClose: () => void;
  /** Открывает ⌘K-палитру (§2.3) — сама палитра монтируется в app-layout.tsx. */
  onOpenPalette: () => void;
}

interface NavItemDef {
  to: string;
  label: string;
  icon: LucideIcon;
  isActive: boolean;
}

const THEME_ORDER: Theme[] = ['dark', 'light', 'system'];
const THEME_ICON: Record<Theme, LucideIcon> = { dark: Moon, light: Sun, system: Monitor };
const THEME_LABEL: Record<Theme, string> = {
  dark: t('componentsThemeDark'),
  light: t('componentsThemeLight'),
  system: t('componentsThemeSystem'),
};

export default function Sidebar({
  mode,
  isCollapsed,
  isOpen: _isOpen,
  onToggle,
  onClose,
  onOpenPalette,
}: SidebarProps) {
  const location = useLocation();
  const params = useParams();
  const activeProjectId = params.id;
  const collapsed = isCollapsed;
  const { theme, setTheme } = useTheme();

  // Полный перезагруз, а не navigate: чистим весь клиентский кэш react-query
  // (в нём остаются проекты, статусы — не должны пережить выход). Сервер уже
  // погасил сессию; при ошибке всё равно уводим на /login, потому что кнопка
  // «выйти», которая иногда не выходит, хуже её отсутствия.
  async function handleLogout() {
    try {
      await logout();
    } catch {
      toast.error(t('componentsSidebarLogoutFailed'));
    } finally {
      window.location.href = appPath('/login');
    }
  }

  const { data: projects, isLoading } = useQuery({
    queryKey: ['projects'],
    queryFn: fetchProjects,
    refetchInterval: POLLING_INTERVALS.projects,
  });

  function cycleTheme() {
    const idx = THEME_ORDER.indexOf(theme);
    setTheme(THEME_ORDER[(idx + 1) % THEME_ORDER.length]!);
  }

  function handleOpenPalette() {
    if (mode === 'mobile') onClose();
    onOpenPalette();
  }

  const platformItems: NavItemDef[] = [
    {
      to: '/',
      label: t('componentsNavOverview'),
      icon: LayoutDashboard,
      isActive: location.pathname === '/',
    },
    {
      to: '/servers',
      label: t('componentsNavServers'),
      icon: Server,
      isActive: location.pathname.startsWith('/servers'),
    },
    {
      to: '/cms',
      label: t('componentsNavCms'),
      icon: PanelsTopLeft,
      isActive: location.pathname === '/cms',
    },
  ];

  // Один пункт вместо шести (спека 2026-09-06-panel-ia): разделы — вкладки
  // `settings-layout.tsx`. Активность — по ПРЕФИКСУ, иначе на вкладке
  // «Бэкапы» пункт гаснет (ловушка 2 спеки).
  const settingsItem: NavItemDef = {
    to: '/settings',
    label: t('componentsNavSettings'),
    icon: Settings,
    isActive: location.pathname.startsWith('/settings'),
  };
  const accountItem: NavItemDef = {
    to: '/account',
    label: t('componentsNavMyAccount'),
    icon: UserRound,
    isActive: location.pathname === '/account',
  };

  const ThemeIcon = THEME_ICON[theme];
  const showCollapsedControls = collapsed && mode !== 'mobile';

  return (
    <aside
      className={cn(
        'flex h-screen flex-col border-r border-sidebar-border bg-sidebar-background transition-all duration-200 ease-in-out',
        // Было w-60 — фиксированные 240 px: 75% экрана на 320-px телефоне,
        // 56% на 430-px. Теперь доля экрана с потолком max-w-80 (320 px),
        // чтобы на планшете панель не растянулась на три четверти широкого
        // экрана.
        mode === 'mobile'
          ? 'w-[78%] max-w-80 pb-[env(safe-area-inset-bottom)] pointer-events-auto'
          : collapsed
            ? 'w-14'
            : 'w-60',
      )}
    >
      {/* Logo + Collapse / Close */}
      <div
        className={cn(
          'flex h-14 shrink-0 items-center border-b border-sidebar-border px-3',
          showCollapsedControls ? 'justify-center' : 'justify-between',
        )}
      >
        {(!collapsed || mode === 'mobile') && (
          <NavLink
            to="/"
            className="flex items-center gap-2 font-semibold text-sidebar-foreground"
            onClick={mode === 'mobile' ? onClose : undefined}
          >
            <BrandMark className="h-5 w-auto text-accent-brand" />
            <span className="text-sm">{BRAND_NAME}</span>
          </NavLink>
        )}

        {mode === 'mobile' ? (
          <Button
            variant="ghost"
            size="icon"
            onClick={onClose}
            className="h-[var(--fd-control-h)] w-[var(--fd-control-h)] text-muted-foreground hover:text-sidebar-foreground"
            aria-label={t('componentsSidebarCloseMenu')}
          >
            <X className="h-4 w-4" />
          </Button>
        ) : (
          <Button
            variant="ghost"
            size="icon"
            onClick={onToggle}
            className="text-muted-foreground hover:text-sidebar-foreground"
            aria-label={collapsed ? t('componentsSidebarExpand') : t('componentsSidebarCollapse')}
          >
            {collapsed ? (
              <PanelLeftOpen className="h-4 w-4" />
            ) : (
              <PanelLeftClose className="h-4 w-4" />
            )}
          </Button>
        )}
      </div>

      {/* ⌘K search */}
      <div className="px-2 pt-2">
        {showCollapsedControls ? (
          <TooltipProvider delayDuration={200}>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={handleOpenPalette}
                  className="flex w-full items-center justify-center rounded-md p-2 text-muted-foreground transition-colors hover:bg-sidebar-accent/30 hover:text-sidebar-foreground"
                  aria-label={t('componentsSidebarSearch')}
                >
                  <Search className="h-4 w-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">{t('componentsSidebarSearchTooltip')}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        ) : (
          <button
            type="button"
            onClick={handleOpenPalette}
            className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-sidebar-accent/30 hover:text-sidebar-foreground"
          >
            <Search className="h-4 w-4 shrink-0" />
            <span className="flex-1 text-left">{t('componentsSidebarSearch')}</span>
            <span className="text-xs text-muted-foreground">⌘K</span>
          </button>
        )}
      </div>

      <Separator className="mx-2 my-2 w-auto" />

      {/* ПЛАТФОРМА */}
      <div className="px-2">
        {!collapsed && (
          <div className="px-1 pb-1">
            <span className="text-micro uppercase tracking-wider text-muted-foreground">
              {t('componentsSidebarGroupPlatform')}
            </span>
          </div>
        )}
        <div className="flex flex-col gap-0.5">
          {platformItems.map((item) => (
            <SidebarNavLink
              key={item.to}
              item={item}
              collapsed={collapsed}
              mode={mode}
              onClick={mode === 'mobile' ? onClose : undefined}
            />
          ))}
        </div>
      </div>

      <Separator className="mx-2 my-2 w-auto" />

      {/* ПРОЕКТЫ */}
      <div className="flex min-h-0 flex-1 flex-col">
        {!collapsed && (
          <div className="flex items-center justify-between px-3 pb-1">
            <span className="text-micro font-medium uppercase tracking-wider text-muted-foreground">
              {t('componentsSidebarGroupProjects')}
            </span>
            <NavLink
              to="/projects/new"
              onClick={mode === 'mobile' ? onClose : undefined}
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-sidebar-accent/30 hover:text-sidebar-foreground"
              aria-label={t('componentsNewProject')}
              title={t('componentsNewProject')}
            >
              <Plus className="h-4 w-4" />
            </NavLink>
          </div>
        )}

        <ScrollArea className="flex-1 px-2">
          <div className="flex flex-col gap-0.5">
            {isLoading ? (
              <ProjectsSkeleton collapsed={collapsed} />
            ) : projects && projects.length > 0 ? (
              projects.map((project) =>
                showCollapsedControls ? (
                  <TooltipProvider key={project.id} delayDuration={200}>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <div>
                          <SidebarProjectItem
                            project={project}
                            isActive={activeProjectId === project.id}
                            collapsed
                          />
                        </div>
                      </TooltipTrigger>
                      <TooltipContent side="right">{project.name}</TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                ) : (
                  <SidebarProjectItem
                    key={project.id}
                    project={project}
                    isActive={activeProjectId === project.id}
                    onClick={mode === 'mobile' ? onClose : undefined}
                  />
                ),
              )
            ) : (
              !collapsed && (
                <p className="px-2.5 py-1.5 text-xs text-muted-foreground">
                  {t('componentsSidebarNoProjects')}
                </p>
              )
            )}
          </div>
        </ScrollArea>

        {/* Свёрнутый режим: заголовка группы нет, «+» — отдельной строкой под списком. */}
        {showCollapsedControls && (
          <>
            <Separator className="mx-2 my-2 w-auto" />
            <div className="px-2 pb-1">
              <TooltipProvider delayDuration={200}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <NavLink
                      to="/projects/new"
                      className="flex items-center justify-center rounded-md p-2 text-muted-foreground transition-colors hover:bg-sidebar-accent/30 hover:text-sidebar-foreground"
                      aria-label={t('componentsNewProject')}
                    >
                      <Plus className="h-4 w-4" />
                    </NavLink>
                  </TooltipTrigger>
                  <TooltipContent side="right">{t('componentsNewProject')}</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>
          </>
        )}
      </div>

      <Separator className="mx-2 w-auto" />

      {/* НАСТРОЙКИ — один пункт, заголовку группы над ним не с чем спорить. */}
      <div className="px-2 pt-2">
        <SidebarNavLink
          item={accountItem}
          collapsed={collapsed}
          mode={mode}
          onClick={mode === 'mobile' ? onClose : undefined}
        />
        <SidebarNavLink
          item={settingsItem}
          collapsed={collapsed}
          mode={mode}
          onClick={mode === 'mobile' ? onClose : undefined}
        />
      </div>

      <Separator className="mx-2 mt-2 w-auto" />

      {/* Тема + выход — pinned to bottom */}
      <div
        className={cn(
          'flex gap-1 px-2 py-2',
          showCollapsedControls ? 'flex-col items-center' : 'flex-row items-center justify-between',
        )}
      >
        {showCollapsedControls ? (
          <TooltipProvider delayDuration={200}>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={cycleTheme}
                  className="flex items-center justify-center rounded-md p-2 text-muted-foreground transition-colors hover:bg-sidebar-accent/30 hover:text-sidebar-foreground"
                  aria-label={ru.componentsSidebarThemeAria(THEME_LABEL[theme])}
                >
                  <ThemeIcon className="h-4 w-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">
                {ru.componentsSidebarThemeTooltip(THEME_LABEL[theme])}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        ) : (
          <button
            type="button"
            onClick={cycleTheme}
            className="flex items-center justify-center rounded-md p-2 text-muted-foreground transition-colors hover:bg-sidebar-accent/30 hover:text-sidebar-foreground"
            aria-label={ru.componentsSidebarThemeAria(THEME_LABEL[theme])}
            title={ru.componentsSidebarThemeTitle(THEME_LABEL[theme])}
          >
            <ThemeIcon className="h-4 w-4" />
          </button>
        )}

        {showCollapsedControls ? (
          <TooltipProvider delayDuration={200}>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="flex w-full items-center justify-center rounded-md p-2 text-muted-foreground transition-colors hover:bg-sidebar-accent/30 hover:text-sidebar-foreground"
                  aria-label={t('componentsSidebarLogout')}
                >
                  <LogOut className="h-4 w-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">{t('componentsSidebarLogout')}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        ) : (
          <button
            type="button"
            onClick={handleLogout}
            className="flex flex-1 items-center justify-end gap-1.5 rounded-md px-2 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-sidebar-accent/30 hover:text-sidebar-foreground"
          >
            <LogOut className="h-4 w-4 shrink-0" />
            <span>{t('componentsSidebarLogout')}</span>
          </button>
        )}
      </div>

      {/* Версия релиза — только в развёрнутом сайдбаре: в свёрнутом (56px)
          номер не помещается, а обрезанный номер хуже, чем его отсутствие. */}
      {!showCollapsedControls && <SidebarVersion />}
    </aside>
  );
}

/**
 * Номер установленного релиза мелкой строкой в самом низу — «в уголке», чтобы
 * при разговоре о баге не приходилось лезть на сервер за версией.
 *
 * Приходит с сервера вместе с метриками (`GET /api/system` → `version`):
 * SPA собирается один раз и лежит внутри тарбола, номер релиза появляется
 * позже — при упаковке. Запрос разовый и общий с остальными потребителями
 * метрик (ключ `['system']`), поэтому подвал сайдбара не добавляет опроса.
 * Пока версии нет — строки нет: скелет ради шести символов внизу экрана
 * дёргал бы глаз на каждой загрузке.
 */
function SidebarVersion() {
  const { data } = useQuery({
    queryKey: ['system'],
    queryFn: fetchSystemMetrics,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  /**
   * Вышел ли новый релиз (спека 2026-09-07-self-update, §5.2). Отдельный
   * запрос, а не поле метрик: `GET /api/system/update` дёшев и локален
   * (`systemctl show` + кэш проверки в KV, GitHub он не трогает), но, в
   * отличие от версии, ПРОТУХАЕТ — поэтому `staleTime: Infinity` ему не
   * подходит, и опрашивается он раз в минуту. Ключ общий с карточкой
   * «Обновления» — второго запроса при открытых настройках не появляется.
   * `retry: false`: во время рестарта панели этот запрос обязан просто
   * промолчать, а не растягивать ретраи на весь подвал.
   */
  const { data: selfUpdate } = useQuery({
    queryKey: ['self-update'],
    queryFn: fetchSelfUpdateStatus,
    refetchInterval: 60_000,
    retry: false,
  });

  const version = data?.version;
  if (!version) return null;

  const newVersion = selfUpdate?.updateAvailable ? (selfUpdate.latest?.version ?? null) : null;

  return (
    <NavLink
      to="/settings/about"
      title={
        newVersion
          ? ru.componentsSidebarUpdateAvailable(newVersion)
          : ru.componentsSidebarVersionTitle(version)
      }
      className="px-3 pb-2 text-micro font-mono text-muted-foreground/70 transition-colors hover:text-muted-foreground"
    >
      {version}
      {/* Точка, а не число: подробности живут в подсказке и на «О системе». */}
      {newVersion && (
        <span
          aria-hidden
          className="ml-1 inline-block size-1.5 rounded-full bg-accent-brand align-middle"
        />
      )}
    </NavLink>
  );
}

function SidebarNavLink({
  item,
  collapsed,
  mode,
  onClick,
}: {
  item: NavItemDef;
  collapsed: boolean;
  mode: SidebarMode;
  onClick?: () => void;
}) {
  const showCollapsed = collapsed && mode !== 'mobile';
  const Icon = item.icon;

  const link = (
    <NavLink
      to={item.to}
      onClick={onClick}
      className={cn(
        'flex items-center rounded-md text-sm transition-colors',
        showCollapsed ? 'justify-center p-2' : 'gap-2.5 px-2.5 py-1.5',
        item.isActive
          ? 'bg-secondary font-medium text-accent-brand'
          : 'text-muted-foreground hover:bg-sidebar-accent/30 hover:text-sidebar-foreground',
      )}
      aria-label={showCollapsed ? item.label : undefined}
    >
      <Icon className="h-4 w-4 shrink-0" />
      {!showCollapsed && <span>{item.label}</span>}
    </NavLink>
  );

  return showCollapsed ? (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>{link}</TooltipTrigger>
        <TooltipContent side="right">{item.label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  ) : (
    link
  );
}

function ProjectsSkeleton({ collapsed }: { collapsed: boolean }) {
  return (
    <>
      {Array.from({ length: 3 }).map((_, i) => (
        <div
          key={i}
          className={cn(
            'flex items-center gap-2.5 rounded-md px-2.5 py-1.5',
            collapsed && 'justify-center px-0',
          )}
        >
          <div className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-muted" />
          {!collapsed && (
            <div
              className="h-3.5 animate-pulse rounded bg-muted"
              style={{ width: `${60 + i * 20}px` }}
            />
          )}
        </div>
      ))}
    </>
  );
}
