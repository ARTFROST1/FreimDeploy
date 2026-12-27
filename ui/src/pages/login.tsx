import { useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { Eye, EyeOff, Loader2, ShieldCheck, KeyRound, User } from 'lucide-react';
import { toast } from 'sonner';

import { login, solvePow } from '@/api/auth';
import { BRAND_NAME, DEFAULT_LOGIN_USERNAME } from '@fd/shared';
import { BrandMark } from '@/components/brand-mark';
import { ru, t } from '@/i18n';
import { canSubmitLogin, usernameHint } from '@/lib/login-form';
import { Button, Input, OtpInput, Card, CardHeader, CardContent, CardFooter } from '@fd/uikit';

/**
 * Login is a three-factor flow now:
 *   1. proof-of-work — solved in the browser before the request is sent, so a
 *      credential-stuffing run costs CPU per attempt instead of being free;
 *   2. password;
 *   3. a 6-digit TOTP code (or a one-time recovery code), once enrolled.
 *
 * The second-factor field only appears after the server answers TOTP_REQUIRED,
 * which it does ONLY when the password was already correct — so the field's
 * appearance is never an oracle for a wrong password.
 *
 * Task П4 turned the hidden `username` placeholder into a real field,
 * pre-filled with `owner`. F-25 (2026-08-30) made that name REQUIRED: an empty
 * field no longer means `owner` server-side, because a blank form silently
 * logging in the most privileged account stopped being obvious once the panel
 * had three accounts. The pre-fill stays — it is who logs in here on almost
 * every install — and a hint under the field names `owner` explicitly, so the
 * one person whose saved password-manager entry has no username in it is told
 * what to type instead of being refused in silence.
 *
 * The emptiness check is a FORM refusal (the button stays disabled), never a
 * server answer about accounts: whether some account exists is answered by one
 * uniform «Неверное имя пользователя или пароль» and nothing else.
 */
export default function LoginPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [username, setUsername] = useState(DEFAULT_LOGIN_USERNAME);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [powProgress, setPowProgress] = useState<number | null>(null);

  const [needsTotp, setNeedsTotp] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState('');

  const secondFactorValue = useRecovery ? recoveryCode : totpCode;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (
      !canSubmitLogin({ username, password, isLoading, needsTotp, secondFactor: secondFactorValue })
    )
      return;

    setIsLoading(true);
    try {
      // Solved fresh on every attempt: challenges are one-time server-side, so a
      // retry after a wrong code must not replay the previous solution.
      setPowProgress(0);
      const pow = await solvePow(setPowProgress);
      setPowProgress(null);

      await login({
        // Триммим здесь тоже: схема сделает то же самое, но кнопка и запрос
        // должны считать «пусто» одинаково, иначе « » прошло бы мимо гарда.
        username: username.trim(),
        password,
        pow,
        ...(needsTotp && useRecovery ? { recoveryCode } : {}),
        ...(needsTotp && !useRecovery ? { totpCode } : {}),
      });

      const raw = searchParams.get('returnTo') ?? '/';
      // Only ever navigate within the app: a `//evil.tld` value would otherwise
      // become a post-login redirect off-site.
      const returnTo = raw.startsWith('/') && !raw.startsWith('//') ? raw : '/';
      navigate(returnTo, { replace: true });
    } catch (err) {
      const error = err as Error & { code?: string; retryAfterSec?: number };
      switch (error.code) {
        case 'TOTP_REQUIRED':
          // Password was right — reveal the second field rather than showing an error.
          setNeedsTotp(true);
          break;
        case 'TOTP_INVALID':
          toast.error(useRecovery ? t('authLoginRecoveryInvalid') : t('authLoginTotpInvalid'));
          setTotpCode('');
          setRecoveryCode('');
          break;
        case 'ACCOUNT_LOCKED':
          toast.error(ru.authLoginAccountLocked(error.retryAfterSec ?? 60));
          break;
        case 'TOTP_LOCKED':
          // Narrower than ACCOUNT_LOCKED: five wrong codes shut the second
          // factor for 15 minutes while the password stays valid.
          toast.error(ru.authLoginTotpLocked(Math.ceil((error.retryAfterSec ?? 900) / 60)));
          setTotpCode('');
          setRecoveryCode('');
          break;
        case 'VALIDATION_ERROR':
          // Форма не даёт отправить пустое имя, так что сюда попадает только
          // клиент мимо неё (старый ui/dist, curl). Показываем причину дословно
          // — она про ФОРМУ и одинакова для всех, аккаунты в ней не участвуют.
          toast.error(error.message);
          break;
        case 'TOO_MANY_REQUESTS':
          toast.error(t('authLoginTooManyRequests'));
          break;
        case 'POW_REQUIRED':
        case 'POW_INVALID':
          toast.error(t('authLoginPowFailed'));
          break;
        default:
          // Same wording as the server's uniform rejection: an unknown account,
          // a disabled one and a wrong password must be indistinguishable.
          toast.error(t('authLoginBadCredentials'));
      }
    } finally {
      setIsLoading(false);
      setPowProgress(null);
    }
  }

  const buttonLabel = () => {
    if (powProgress !== null) return ru.authLoginPowProgress(Math.round(powProgress * 100));
    if (isLoading) return t('authLoginSubmitting');
    return needsTotp ? t('authLoginConfirm') : t('authLoginSubmit');
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background bg-[radial-gradient(ellipse_at_center,_var(--tw-gradient-stops))] from-foreground/5 via-transparent to-transparent p-4">
      {/* Тень задаётся токеном Tailwind, а не `shadow-black/40`: прибитый чёрный
          цвет тени рассчитан на тёмную тему, а панель по умолчанию тёмная лишь
          пока владелец не переключил её. Та же `shadow-lg`, что у карточки
          мастера установки, — два экрана до входа обязаны выглядеть одинаково. */}
      <Card className="w-full max-w-sm shadow-lg">
        <CardHeader className="items-center space-y-3 pb-2">
          <div className="flex items-center justify-center rounded-lg bg-accent-brand/10 p-3">
            <BrandMark className="h-8 w-auto text-accent-brand" />
          </div>
          <div className="space-y-1 text-center">
            <h1 className="text-xl font-bold tracking-tight">{BRAND_NAME}</h1>
            <p className="text-sm text-muted-foreground">
              {needsTotp ? t('authLoginTotpSubtitle') : t('authLoginSubtitle')}
            </p>
          </div>
        </CardHeader>

        <form onSubmit={handleSubmit}>
          <CardContent className="space-y-4">
            {/*
              Настоящее поле имени пользователя (задача П4). До неё здесь стояло
              скрытое поле-заглушка (QA F-09): администратор был один, вводить
              было нечего, но без поля с autocomplete="username" Chrome не
              распознавал форму как форму входа — не предлагал сохранить пароль,
              а значит не работал и вход по отпечатку пальца. Теперь поле
              видимое и настоящее; свойство «форма распознаётся менеджером
              паролей» сохранено тем же атрибутом.

              Пусто больше НЕ значит owner (F-25): сервер отвергает пустое имя
              как ошибку формы, а не подставляет владельца молча. Поле
              обязательное, предзаполнено `owner`, а под ним — подсказка на тот
              единственный случай, ради которого всё это и делается: у кого в
              менеджере паролей сохранён вход БЕЗ имени, тот увидит, что набрать.
            */}
            <div className="space-y-1.5">
              <div className="relative">
                <User className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  type="text"
                  name="username"
                  placeholder={t('authLoginUsernameLabel')}
                  aria-label={t('authLoginUsernameLabel')}
                  autoComplete="username"
                  required
                  aria-invalid={usernameHint(username) !== null}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  // Фокус уходит на имя ТОЛЬКО когда его нет: на обычном входе
                  // поле уже заполнено `owner`, и курсор должен стоять в пароле,
                  // чтобы менеджер паролей и вход по отпечатку работали как
                  // раньше.
                  autoFocus={!needsTotp && usernameHint(username) !== null}
                  disabled={isLoading || needsTotp}
                  className="pl-8"
                />
              </div>
              {usernameHint(username) && (
                <p className="text-xs text-muted-foreground">{usernameHint(username)}</p>
              )}
            </div>

            <div className="relative">
              <Input
                type={showPassword ? 'text' : 'password'}
                name="password"
                placeholder={t('authLoginPasswordLabel')}
                // Плейсхолдер исчезает при вводе, поэтому он не подпись: без
                // aria-label поле пароля остаётся безымянным для скринридера
                // (у соседнего поля имени такой label уже был).
                aria-label={t('authLoginPasswordLabel')}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoFocus={!needsTotp && usernameHint(username) === null}
                autoComplete="current-password"
                disabled={isLoading || needsTotp}
                className="pr-10"
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                aria-label={showPassword ? t('authPasswordHide') : t('authPasswordShow')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground transition-colors hover:text-foreground"
                // Вне порядка табуляции намеренно: Tab из пароля должен вести на
                // «Войти», иначе вход с клавиатуры удлиняется на глазик.
                tabIndex={-1}
              >
                {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </button>
            </div>

            {needsTotp && (
              <div className="space-y-3 rounded-md border border-border/60 bg-muted/30 p-3">
                <div className="flex items-center gap-2 text-sm font-medium">
                  {/* Цвет наследуется от заголовка блока: своего токена у
                      «информационного синего» в системе нет, а `--link`
                      зарезервирован за ссылками (комментарий в tokens.css). */}
                  <ShieldCheck className="size-4" />
                  {t('authLoginTwoFactor')}
                </div>

                {useRecovery ? (
                  <Input
                    placeholder={t('authLoginRecoveryPlaceholder')}
                    value={recoveryCode}
                    onChange={(e) => setRecoveryCode(e.target.value)}
                    autoFocus
                    autoComplete="one-time-code"
                    disabled={isLoading}
                  />
                ) : (
                  <OtpInput
                    value={totpCode}
                    onChange={setTotpCode}
                    autoFocus
                    disabled={isLoading}
                    aria-label={t('authLoginOtpLabel')}
                  />
                )}

                <button
                  type="button"
                  onClick={() => {
                    setUseRecovery(!useRecovery);
                    setTotpCode('');
                    setRecoveryCode('');
                  }}
                  // Единственная фокусируемая кнопка экрана входа, нарисованная
                  // не примитивом Button: кольцо фокуса приходится описать
                  // руками, теми же токенами, что использует Button.
                  className="flex items-center gap-1.5 rounded-sm text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <KeyRound className="size-3" />
                  {useRecovery ? t('authLoginUseTotp') : t('authLoginUseRecovery')}
                </button>
              </div>
            )}

            <Button
              type="submit"
              className="w-full"
              disabled={
                !canSubmitLogin({
                  username,
                  password,
                  isLoading,
                  needsTotp,
                  secondFactor: secondFactorValue,
                })
              }
            >
              {(isLoading || powProgress !== null) && <Loader2 className="animate-spin" />}
              {buttonLabel()}
            </Button>
          </CardContent>
        </form>

        <CardFooter className="justify-center pb-6">
          <p className="text-center text-xs text-muted-foreground">
            {t('authLoginForgotPassword')}{' '}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-micro">
              sudo frostdeploy reset-password
            </code>
          </p>
        </CardFooter>
      </Card>
    </div>
  );
}
