import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@fd/uikit';
import { PasswordSection } from '@/components/settings-password-section';
import { TotpSection, SessionsSection } from '@/pages/security';
import SettingsUsersPage from '@/pages/settings-users';
import { useCurrentUser } from '@/hooks/use-current-user';
import { can, roleLabel } from '@/lib/permissions';
import { t } from '@/i18n';

/** Личные действия доступны любой роли; управление всеми аккаунтами — владельцу. */
export default function AccountPage() {
  const { user } = useCurrentUser();

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6 p-6">
      <div>
        <h1 className="text-xl font-semibold">{t('platformAccountTitle')}</h1>
        <p className="text-sm text-muted-foreground">{t('platformAccountSubtitle')}</p>
      </div>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('platformAccountIdentity')}</CardTitle>
          <CardDescription>{t('platformAccountIdentityHint')}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 text-sm sm:grid-cols-2">
          <div>
            <p className="text-xs text-muted-foreground">{t('platformAccountUsername')}</p>
            <p>{user?.displayName || user?.username || '—'}</p>
            {user?.displayName && <p className="font-mono text-xs">{user.username}</p>}
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('platformAccountRole')}</p>
            <p>{user ? roleLabel(user.role) : '—'}</p>
          </div>
        </CardContent>
      </Card>
      <PasswordSection />
      <TotpSection />
      <SessionsSection />
      {can(user, 'manage_users') && <SettingsUsersPage />}
    </div>
  );
}
