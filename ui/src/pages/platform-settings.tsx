import { GitHubSection } from '@/components/settings-github-section';
import { ServerSection } from '@/components/settings-server-section';
import { DomainSection } from '@/components/settings-domain-section';
import { AdminDomainSection } from '@/components/settings-admin-domain-section';
import { NotifySection } from '@/components/settings-notify-section';

import { can } from '@/lib/permissions';
import { useCurrentUser } from '@/hooks/use-current-user';
import { t } from '@/i18n';

export default function PlatformSettingsPage() {
  const { user } = useCurrentUser();
  /**
   * ROADMAP §6.20а, инвариант 8 («скрытая кнопка = отвергнутый запрос»).
   *
   * Страница была видна оператору целиком, хотя сервер закрыл `PUT /settings`,
   * `/ip-whitelist`, `/dns-verify`, `/notify-test` и раскрытие PAT правом
   * `manage_settings`. Гейт правильный, а UX — нет: оператор видел формы, жал
   * «Сохранить» и получал 403, а список доступа по IP и вовсе встречал его
   * ошибкой загрузки — `GET /ip-whitelist` тоже за этим правом.
   *
   * Вне гейта остаётся ОДНА карточка — сведения о сервере (`view`). Смена
   * СВОЕГО пароля (`PUT /api/settings/password` не гейтится вовсе — свой
   * пароль обязан уметь сменить любой аккаунт) находится на `/account`:
   * там она первое, что человек ищет, рядом
   * со вторым фактором и сессиями, а не на странице, где всё остальное — под
   * `manage_settings`.
   */
  const platformWide = can(user, 'manage_settings');

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold">{t('platformSettingsTitle')}</h2>
        <p className="text-sm text-muted-foreground">
          {platformWide ? t('platformSettingsSubtitleAll') : t('platformSettingsSubtitleOwn')}
        </p>
      </div>
      {platformWide && (
        <>
          <GitHubSection />
          <DomainSection />
          <AdminDomainSection />
          <NotifySection />
        </>
      )}
      <ServerSection />
    </div>
  );
}
