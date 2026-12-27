import { useState } from 'react';
import { Eye, EyeOff, Loader2 } from 'lucide-react';
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Label,
  OtpInput,
  Progress,
} from '@fd/uikit';
import { fetchPowChallenge, login, type ApiError } from './api';
import { solvePow } from './pow';
import { t, ru } from './i18n';

/**
 * `onLoggedIn` receives whether the server says this client still has to
 * replace an owner-issued password — the App shell routes to the
 * change-password screen on true, because every /api/content/* call would
 * answer 403 PASSWORD_CHANGE_REQUIRED until it is done.
 */
export function LoginPage({
  onLoggedIn,
}: {
  onLoggedIn: (result: { mustChangePassword: boolean }) => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  // Only rendered after the server has answered TOTP_REQUIRED: most clients
  // never enable TOTP (it is optional by design), and a permanently visible
  // "code" box on a public login form is pure confusion for them.
  const [needsTotp, setNeedsTotp] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // 0..1 while the proof-of-work runs, null otherwise.
  const [powProgress, setPowProgress] = useState<number | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    setError(null);
    try {
      // A fresh challenge per attempt: the server SPENDS a challenge on its
      // first successful verification, so retrying with the previous one would
      // be rejected as replayed.
      const challenge = await fetchPowChallenge();
      setPowProgress(0);
      const { nonce } = await solvePow(challenge.challenge, challenge.difficulty, setPowProgress);
      setPowProgress(null);

      const result = await login(email, password, { ...challenge, nonce }, totpCode || undefined);
      onLoggedIn({ mustChangePassword: result.mustChangePassword });
    } catch (err) {
      setPowProgress(null);
      const apiError = err as ApiError;
      if (apiError.code === 'TOTP_REQUIRED') {
        // Not a failure to paint in red: the password was accepted, the form
        // just needs the second factor now.
        setNeedsTotp(true);
        setError(null);
      } else if (apiError.code === 'ACCOUNT_LOCKED') {
        setError(
          typeof apiError.retryAfterSec === 'number'
            ? ru.lockedRetryIn(apiError.retryAfterSec)
            : t('accountLocked'),
        );
      } else {
        if (apiError.code === 'TOTP_INVALID') setNeedsTotp(true);
        setError(err instanceof Error ? err.message : t('loginFailedGeneric'));
      }
    } finally {
      setPending(false);
    }
  }

  const submitLabel =
    powProgress !== null
      ? ru.powProgress(Math.round(powProgress * 100))
      : pending
        ? t('signingIn')
        : t('signIn');

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle className="text-center text-xl">{t('loginTitle')}</CardTitle>
        </CardHeader>
        <form onSubmit={handleSubmit}>
          <CardContent className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="portal-login-email">{t('email')}</Label>
              <Input
                id="portal-login-email"
                type="email"
                value={email}
                autoComplete="username"
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="portal-login-password">{t('password')}</Label>
              <div className="relative">
                <Input
                  id="portal-login-password"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  autoComplete="current-password"
                  onChange={(e) => setPassword(e.target.value)}
                  className="pr-10"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? t('hidePassword') : t('showPassword')}
                  title={showPassword ? t('hidePassword') : t('showPassword')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground transition-colors hover:text-foreground"
                >
                  {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
            </div>

            {needsTotp && (
              <div className="space-y-1.5">
                <Label htmlFor="portal-login-totp">{t('totpLabel')}</Label>
                <OtpInput
                  id="portal-login-totp"
                  value={totpCode}
                  onChange={(v) => setTotpCode(v)}
                  aria-label={t('totpLabel')}
                />
                <p className="text-xs text-muted-foreground">{t('totpHint')}</p>
              </div>
            )}

            {error && <p className="text-sm text-status-error">{error}</p>}

            {powProgress !== null && (
              <Progress value={powProgress * 100} aria-label={t('powPreparing')} />
            )}

            <Button type="submit" size="lg" className="w-full" disabled={pending}>
              {(pending || powProgress !== null) && <Loader2 className="animate-spin" />}
              {submitLabel}
            </Button>
          </CardContent>
        </form>
      </Card>
    </div>
  );
}
