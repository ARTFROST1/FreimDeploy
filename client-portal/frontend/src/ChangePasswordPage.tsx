import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
} from '@fd/uikit';
import { changePassword } from './api';
import { t } from './i18n';

/**
 * The screen a client lands on when `mustChangePassword` is set.
 *
 * WHY IT EXISTS AT ALL. Server-side, a client with that flag gets 403
 * PASSWORD_CHANGE_REQUIRED from every `/api/content/*` route
 * (src/middleware/password-gate.ts) — the flag is set by provisioning and by an
 * owner-initiated reset, because in both cases the password was chosen by
 * someone else and delivered over WhatsApp/Telegram. Without this screen a
 * freshly provisioned client would be authenticated and completely unable to do
 * anything, with no way to fix it: the gate needs a door.
 *
 * `forced` only changes the copy — nothing here is a security boundary, the
 * server re-verifies the current password and owns the flag.
 */
export function ChangePasswordPage({
  forced,
  onChanged,
}: {
  forced: boolean;
  onChanged: () => void;
}) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [repeatPassword, setRepeatPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    // Checked client-side only because the server has no business knowing the
    // password was typed twice — it is a typo guard, not a rule.
    if (newPassword !== repeatPassword) {
      setError(t('passwordsDoNotMatch'));
      return;
    }
    setPending(true);
    setError(null);
    try {
      await changePassword(currentPassword, newPassword);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('changePasswordFailed'));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle className="text-xl">{t('changePasswordTitle')}</CardTitle>
          {forced && <CardDescription>{t('changePasswordForced')}</CardDescription>}
        </CardHeader>
        <form onSubmit={handleSubmit}>
          <CardContent className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="cp-current-password">{t('currentPassword')}</Label>
              <Input
                id="cp-current-password"
                type="password"
                value={currentPassword}
                autoComplete="current-password"
                onChange={(e) => setCurrentPassword(e.target.value)}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="cp-new-password">{t('newPassword')}</Label>
              <Input
                id="cp-new-password"
                type="password"
                value={newPassword}
                autoComplete="new-password"
                onChange={(e) => setNewPassword(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">{t('passwordRuleHint')}</p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="cp-repeat-password">{t('repeatNewPassword')}</Label>
              <Input
                id="cp-repeat-password"
                type="password"
                value={repeatPassword}
                autoComplete="new-password"
                onChange={(e) => setRepeatPassword(e.target.value)}
              />
            </div>

            {error && <p className="text-sm text-status-error">{error}</p>}

            <Button type="submit" size="lg" className="w-full" disabled={pending}>
              {pending && <Loader2 className="animate-spin" />}
              {pending ? t('savingPassword') : t('savePassword')}
            </Button>
          </CardContent>
        </form>
      </Card>
    </div>
  );
}
