import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Shield, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { changePassword } from '@/api/auth';
import { mutationErrorText } from '@/lib/mutation-error';
import { ADMIN_PASSWORD_MIN, changePasswordSchema } from '@fd/shared';
import {
  Button,
  Input,
  Label,
  Card,
  CardHeader,
  CardContent,
  CardTitle,
  CardDescription,
} from '@fd/uikit';
import { ru, t } from '@/i18n';

// ---------------------------------------------------------------------------
// Password section
// ---------------------------------------------------------------------------

export function PasswordSection() {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  const mutation = useMutation({
    mutationFn: () => changePassword({ currentPassword, newPassword }),
    onSuccess: () => {
      toast.success(t('platformSettingsPasswordChanged'));
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    },
    /**
     * Единственный частый отказ здесь — 401 `UNAUTHORIZED`, и его текст
     * сервер отдаёт по-английски («Current password is incorrect»): показать
     * его как есть значило бы нарушить вторую половину инварианта 12
     * («по-русски»). Поэтому этот код переводим, а всё остальное (лимит
     * попыток, zod-разбор нового пароля) доезжает текстом сервера.
     */
    onError: (err: Error & { code?: string }) =>
      toast.error(
        err.code === 'UNAUTHORIZED'
          ? t('platformSettingsPasswordWrong')
          : mutationErrorText(err, t('platformSettingsPasswordFailed')),
      ),
  });

  // Те же правила, что у сервера (@fd/shared), а не «минимум 8» текстом: ровно
  // это расхождение стоило получаса в мастере настройки (QA F-05).
  const newPasswordProblem =
    newPassword.length > 0
      ? (changePasswordSchema.shape.newPassword.safeParse(newPassword).error?.issues[0]?.message ??
        null)
      : null;
  const mismatch = confirmPassword.length > 0 && confirmPassword !== newPassword;
  const canSubmit =
    currentPassword.length > 0 &&
    newPassword.length > 0 &&
    !newPasswordProblem &&
    confirmPassword === newPassword &&
    !mutation.isPending;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    mutation.mutate();
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Shield className="size-4" />
          {t('platformSettingsPasswordTitle')}
        </CardTitle>
        <CardDescription>{t('platformSettingsPasswordHint')}</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="space-y-4 max-w-md">
          <div className="space-y-1.5">
            <Label htmlFor="current-password">{t('platformSettingsCurrentPassword')}</Label>
            <Input
              id="current-password"
              type="password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              autoComplete="current-password"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="new-password">{t('platformSettingsNewPassword')}</Label>
            <Input
              id="new-password"
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              autoComplete="new-password"
            />
            <p className="text-xs text-muted-foreground">
              {ru.platformSettingsPasswordMin(ADMIN_PASSWORD_MIN)}
            </p>
            {newPasswordProblem && (
              <p className="text-xs text-destructive-text">{newPasswordProblem}</p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="confirm-password">{t('platformSettingsRepeatPassword')}</Label>
            <Input
              id="confirm-password"
              type="password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              autoComplete="new-password"
            />
            {mismatch && (
              <p className="text-xs text-destructive-text">
                {t('platformSettingsPasswordMismatch')}
              </p>
            )}
          </div>

          <Button type="submit" disabled={!canSubmit}>
            {mutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            {t('platformSettingsChangePassword')}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
