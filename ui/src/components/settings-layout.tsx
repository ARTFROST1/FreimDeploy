import { Outlet, NavLink } from 'react-router';

import type { Permission } from '@fd/shared';
import { Separator } from '@fd/uikit';
import { cn } from '@/lib/utils';
import { can } from '@/lib/permissions';
import { useCurrentUser } from '@/hooks/use-current-user';
import { t } from '@/i18n';

/**
 * Оболочка настроек — шапка + маршрутные вкладки, точная копия структуры
 * `project-layout.tsx` (спека 2026-09-06-panel-ia, §4): настройки — это
 * «сущность» верхнего уровня, а верхний уровень сущности в этой панели — это
 * вкладки в шапке. Внутренние `<Tabs>` на странице бэкапов остаются: та же
 * форма, что у `/projects/:id/logs`.
 *
 * Адреса детей НЕ меняются — `/settings`, `/settings/security`, … — это
 * инвариант спеки: закладки, доки и витрина продолжают работать.
 */
export const SETTINGS_TABS = [
  { label: t('componentsSettingsTabPlatform'), path: '' },
  { label: t('componentsSettingsTabSecurity'), path: '/security', permission: 'manage_settings' },
  { label: t('componentsSettingsTabBackups'), path: '/backups' },
  { label: t('componentsSettingsTabAbout'), path: '/about' },
] as const satisfies ReadonlyArray<{ label: string; path: string; permission?: Permission }>;

export default function SettingsLayout() {
  const { user } = useCurrentUser();

  return (
    <div className="mx-auto w-full max-w-5xl p-6">
      <div className="space-y-1">
        <h1 className="text-xl font-semibold text-foreground">{t('componentsSettingsTitle')}</h1>
        <p className="text-sm text-muted-foreground">{t('componentsSettingsSubtitle')}</p>
      </div>

      {/* Tab navigation — 1:1 с project-layout.tsx */}
      <div className="mt-4 flex gap-1 overflow-x-auto">
        {SETTINGS_TABS.filter((tab) => !('permission' in tab) || can(user, tab.permission)).map(
          (tab) => (
            <NavLink
              key={tab.path}
              to={`/settings${tab.path}`}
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
          ),
        )}
      </div>

      <Separator />

      <div className="pt-6">
        <Outlet />
      </div>
    </div>
  );
}
