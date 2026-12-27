import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams, Link } from 'react-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Github,
  Loader2,
  ExternalLink,
  CheckCircle2,
  Clock,
  ArrowRight,
  AlertCircle,
} from 'lucide-react';
import { toast } from 'sonner';

import { BRAND_NAME } from '@fd/shared';
import type { GithubAppRepo } from '@fd/shared';
import { Button, Card, Input, Label, Alert, AlertTitle, AlertDescription } from '@fd/uikit';
import { BrandMark } from '@/components/brand-mark';
import { ru, t } from '@/i18n';
import { can } from '@/lib/permissions';
import { useCurrentUser } from '@/hooks/use-current-user';
import { mutationErrorText } from '@/lib/mutation-error';
import {
  fetchGithubAppStatus,
  createGithubAppManifestState,
  fetchGithubAppRepos,
} from '@/api/github-app';
import { fetchSettings, updateSettings } from '@/api/settings';
import {
  githubAppState,
  githubAppInstallUrl,
  githubAppCallbackNotice,
} from '@/lib/github-app-status';
import { submitManifestForm } from '@/lib/github-app-manifest-form';
import { originMatchesPanel } from '@/lib/github-onboarding';

/**
 * Экран первого запуска (дизайн-спека 2026-09-06, §4): GitHub уходит из
 * мастера целиком, а панель, уже открытая на своём домене, сама предлагает
 * подключить его — GitHub App первым, PAT запасным путём под «не получается».
 *
 * Маршрут — верхнеуровневый сосед `/login` и `/setup` (`router.tsx`), НЕ
 * внутри `AppLayout`: тот всегда рисует сайдбар, а этот экран — полноэкранная
 * карточка. Своего компонента-гейта здесь нет — как у `/setup`, а не как у
 * `/` (у `/` он есть: `AuthGuard` в `components/app-layout.tsx:29`). Сессию
 * держит общий HTTP-клиент (`api/client.ts`): 401 с любого из запросов ниже
 * (`SESSION_EXPIRED`) уводит на `/login` тем же путём, что и везде.
 *
 * Состояния — произведение трёх независимых проверок, и порядок ветвления
 * ниже воспроизводит именно это: право → факт подключения → ожидание
 * аппрува → основной путь (домен × состояние App).
 */
export default function WelcomeGithubPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();

  // `installRequested=1` приходит один раз, из /install-callback
  // (routes/github-app.ts, сценарий 4 спеки). Значение читается ДО того, как
  // эффект ниже очистит query — иначе обновление страницы или сам эффект
  // потеряли бы его раньше, чем экран успел бы показать ожидание.
  const [awaitingApproval] = useState(() => searchParams.get('installRequested') === '1');

  // Тот же приём, что в settings-github.tsx: колбэки GitHub возвращают
  // браузер сюда с параметром вместо JSON-ответа — переводим его в тост один
  // раз при монтировании и чистим URL, чтобы обновление страницы не повторило
  // объявление.
  useEffect(() => {
    const notice = githubAppCallbackNotice(searchParams);
    if (!notice) return;
    if (notice.kind === 'success') toast.success(notice.text);
    else toast.error(notice.text);
    setSearchParams({}, { replace: true });
    void queryClient.invalidateQueries({ queryKey: ['github-app-status'] });
    // Deliberately run once on mount only (no react-hooks lint rule enabled
    // in this project to silence) — re-running on every param change would
    // re-fire the toast right after `setSearchParams` clears them below.
  }, []);

  const {
    data: status,
    isLoading: statusLoading,
    isError: statusIsError,
    refetch: refetchStatus,
  } = useQuery({
    queryKey: ['github-app-status'],
    queryFn: fetchGithubAppStatus,
  });
  const {
    data: settings,
    isLoading: settingsLoading,
    isError: settingsIsError,
    refetch: refetchSettings,
  } = useQuery({
    queryKey: ['settings'],
    queryFn: fetchSettings,
  });
  const { user, isLoading: userLoading, isError: userIsError } = useCurrentUser();

  const canManage = can(user, 'manage_settings');
  const panelUrl = settings?.admin_domain ? `https://${settings.admin_domain}` : null;
  const onDomain = originMatchesPanel(panelUrl, window.location.origin);
  const appState = githubAppState(status);
  // Ревью task-6, IMPORTANT-2: отсутствие ключа `github_onboarding` тоже
  // читается сервером как `done` (обратная совместимость установок до этой
  // волны, спека §3) — но у части ИМЕННО таких установок нет ни App, ни PAT
  // вовсе (сценарий 6: «работали так до нас»). `onboarding==='done'` сам по
  // себе не значит «есть credential», поэтому подключённость по PAT
  // подтверждаем тем, что `GET /api/settings` реально отдаёт маску токена.
  const connected =
    appState === 'installed' || (status?.onboarding === 'done' && !!settings?.github_pat);

  const manifestMutation = useMutation({
    mutationFn: createGithubAppManifestState,
    onSuccess: (data) => submitManifestForm(data.createUrl, data.manifest),
    onError: (err) => toast.error(mutationErrorText(err, t('platformGithubAppManifestFailed'))),
  });

  const [repos, setRepos] = useState<GithubAppRepo[] | null>(null);
  const reposMutation = useMutation({
    mutationFn: fetchGithubAppRepos,
    onSuccess: (data) => setRepos(data),
    onError: (err) => toast.error(mutationErrorText(err, t('platformGithubAppReposFailed'))),
  });

  /**
   * «Проверить снова» (сценарий 4 спеки). Установка могла подтвердиться
   * вебхуком, а не колбэком, — тогда `installed` уже true, а `onboarding`
   * всё ещё `pending`, потому что ставить `done` умеет только
   * `/install-callback` (который сюда в этом случае не вернётся вовсе).
   * Достаём статус свежим запросом мимо кэша и, если это тот самый случай,
   * закрываем онбординг сами.
   */
  const checkAgainMutation = useMutation({
    mutationFn: async () => {
      // Ревью task-6, CRITICAL-1: `fetchQuery` наследует глобальный
      // `staleTime: 30_000` (ui/src/app.tsx) — без переопределения кнопка
      // первые 30 секунд после любого чтения статуса тихо отдаёт кэш вместо
      // сети, и ветка «installed, но ещё pending» ниже не увидит свежих
      // данных вообще. `fetchQuery` в остальном репозитории не встречается —
      // ловушка нового вызова, не общее место.
      const fresh = await queryClient.fetchQuery({
        queryKey: ['github-app-status'],
        queryFn: fetchGithubAppStatus,
        staleTime: 0,
      });
      if (fresh.installed && fresh.onboarding !== 'done') {
        await updateSettings({ github_onboarding: 'done' });
        await queryClient.invalidateQueries({ queryKey: ['github-app-status'] });
      }
    },
    onError: (err) => toast.error(mutationErrorText(err, t('onboardingCheckAgainFailed'))),
  });

  const [patValue, setPatValue] = useState('');
  const [patError, setPatError] = useState<string | null>(null);
  const patMutation = useMutation({
    mutationFn: (github_pat: string) => updateSettings({ github_pat }),
    onSuccess: (data) => {
      // Сервер ставит онбординг в `done` только при ВАЛИДНОМ токене (спека
      // §4) — `valid === false` остаётся ошибкой под полем, состояние экрана
      // не меняется.
      if (data.githubToken && !data.githubToken.valid) {
        setPatError(t('platformSettingsTokenRejected'));
        return;
      }
      setPatError(null);
      setPatValue('');
      void queryClient.invalidateQueries({ queryKey: ['github-app-status'] });
      void queryClient.invalidateQueries({ queryKey: ['settings'] });
    },
    onError: (err) => setPatError(mutationErrorText(err, t('platformSettingsPatUpdateFailed'))),
  });

  /**
   * Ревью task-6, CRITICAL-2 (б): аппрув установки может прийти вебхуком
   * `installation.created` (server/src/routes/webhooks.ts), минуя браузер
   * владельца целиком — тогда экран увидит `appState === 'installed'` без
   * единого захода на `/install-callback`, а сервер продолжит считать
   * онбординг `pending`, потому что переводить его в `done` умел только тот
   * колбэк. Спека §8.4 требует перевод по СОСТОЯНИЮ, а не по URL: если
   * подключённость уже видна на экране, самоисцеляемся сами, не дожидаясь,
   * что владелец найдёт кнопку «Проверить снова» на другой ветке экрана.
   * `selfHealedRef` — guard от повторного вызова при каждом ре-рендере, а не
   * от повторного вызова вообще (после инвалидации `onboarding` станет
   * `done`, и условие ниже перестанет выполняться само).
   *
   * Живой прогон 07.09.2026 (v0.19.0) показал, что условие обязано быть
   * `!== 'done'`, а не `=== 'pending'`: после «Позже» состояние `dismissed`
   * переживало установку приложения, экран честно писал «GitHub подключён»,
   * ничего не лечил — и баннер дашборда «GitHub не подключён» возвращался
   * НАВСЕГДА, потому что убрать его через интерфейс было нечем.
   */
  const selfHealedRef = useRef(false);
  const selfHealMutation = useMutation({
    mutationFn: () => updateSettings({ github_onboarding: 'done' }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['github-app-status'] });
    },
  });
  useEffect(() => {
    if (
      appState === 'installed' &&
      status?.onboarding !== 'done' &&
      !selfHealedRef.current &&
      !selfHealMutation.isPending
    ) {
      selfHealedRef.current = true;
      selfHealMutation.mutate();
    }
    // `selfHealMutation` намеренно не в зависимостях: `useMutation`
    // пересоздаёт объект на каждом рендере (как и выше в файле — no
    // react-hooks lint rule enabled в этом проекте, чинить нечего).
  }, [appState, status?.onboarding]);

  const laterMutation = useMutation({
    mutationFn: () => updateSettings({ github_onboarding: 'dismissed' }),
    onSuccess: () => {
      // Ревью task-6, CRITICAL-1: та же ловушка `staleTime: 30_000`
      // (ui/src/app.tsx), что у «Проверить снова» выше — без явного
      // обновления кэша `FirstRunGate` (first-run-gate.tsx) до 30 секунд
      // подряд читает старый `pending` из кэша и тут же уводит с `/` обратно
      // на этот экран, хотя запрос на дашборд уже случился. Пишем
      // `dismissed` в кэш локально (оптимистично — сервер уже подтвердил
      // запись) И инвалидируем, чтобы следующий `useQuery` в гейте получил
      // свежие данные, а не подождал истечения staleTime.
      queryClient.setQueryData(['github-app-status'], (prev: typeof status | undefined) =>
        prev ? { ...prev, onboarding: 'dismissed' } : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ['github-app-status'] });
      navigate('/', { replace: true });
    },
    onError: (err) => toast.error(mutationErrorText(err, t('onboardingDismissFailed'))),
  });

  // Ревью task-6, IMPORTANT-1: без `userLoading`/`userIsError` в этих двух
  // флагах владелец, чей `/api/auth/check` ещё не ответил, на долю секунды
  // видел ветку «только владелец» (`!canManage` при `user === null` до
  // загрузки) — тот же класс мерцания, что и у `settings`/`status` выше.
  const loading = statusLoading || settingsLoading || userLoading;
  const loadError = statusIsError || settingsIsError || userIsError;

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background px-4 py-10">
      <div className="mb-10 flex items-center gap-2.5">
        <BrandMark className="h-8 w-auto text-accent-brand" />
        <span className="text-2xl font-bold tracking-tight">{BRAND_NAME}</span>
      </div>

      <Card className="w-full max-w-md p-6 shadow-lg sm:p-8">
        {loading && (
          <div className="flex items-center justify-center py-10">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        )}

        {/* Ревью task-6, IMPORTANT-3: без этой ветки провал `GET /api/settings`
            оставляет `settings === undefined` → `panelUrl === null` →
            основной блок молча читает это как «не на домене» — ложь, не
            имеющая отношения к домену вообще. Ошибка сети/сервера получает
            свой текст и не притворяется состоянием домена. */}
        {!loading && loadError && (
          <div className="space-y-6">
            <div className="flex items-start gap-3">
              <AlertCircle className="mt-0.5 h-6 w-6 shrink-0 text-status-error" />
              <div>
                <h2 className="text-xl font-semibold">{t('onboardingLoadErrorTitle')}</h2>
                <p className="mt-1 text-sm text-muted-foreground">{t('onboardingLoadErrorLead')}</p>
              </div>
            </div>
            <div className="flex justify-end">
              <Button
                variant="outline"
                onClick={() => {
                  void refetchStatus();
                  void refetchSettings();
                }}
              >
                {t('commonRetry')}
              </Button>
            </div>
          </div>
        )}

        {!loading && !loadError && !canManage && (
          <div className="space-y-6">
            <div className="flex items-start gap-3">
              <Github className="mt-0.5 h-6 w-6 shrink-0 text-muted-foreground" />
              <div>
                <h2 className="text-xl font-semibold">{t('onboardingGithubTitle')}</h2>
                <p className="mt-1 text-sm text-muted-foreground">{t('onboardingOwnerOnly')}</p>
              </div>
            </div>
            <div className="flex justify-end">
              <Button variant="outline" onClick={() => navigate('/')}>
                {t('onboardingGoHome')}
              </Button>
            </div>
          </div>
        )}

        {!loading && !loadError && canManage && connected && (
          <div className="space-y-6">
            <div className="flex items-start gap-3">
              <CheckCircle2 className="mt-0.5 h-6 w-6 shrink-0 text-status-success" />
              <div>
                <h2 className="text-xl font-semibold">{t('onboardingDoneTitle')}</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  {appState === 'installed' ? t('onboardingDoneByApp') : t('onboardingDoneByPat')}
                </p>
              </div>
            </div>

            {appState === 'installed' && (
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => reposMutation.mutate()}
                  disabled={reposMutation.isPending}
                >
                  {reposMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                  {t('onboardingCheckAccess')}
                </Button>
                {repos && (
                  <span className="text-sm text-muted-foreground">
                    {ru.platformGithubAppRepoCount(repos.length)}
                  </span>
                )}
              </div>
            )}

            <div className="flex flex-col gap-2 pt-1 sm:flex-row sm:justify-between">
              <Button variant="ghost" onClick={() => navigate('/')}>
                {t('onboardingGoHome')}
              </Button>
              <Button onClick={() => navigate('/projects/new')}>
                {t('onboardingCreateProject')}
                <ArrowRight className="h-4 w-4" />
              </Button>
            </div>
          </div>
        )}

        {!loading && !loadError && canManage && !connected && awaitingApproval && (
          <div className="space-y-6">
            <div className="flex items-start gap-3">
              <Clock className="mt-0.5 h-6 w-6 shrink-0 text-muted-foreground" />
              <div>
                <h2 className="text-xl font-semibold">{t('onboardingRequestedTitle')}</h2>
                <p className="mt-1 text-sm text-muted-foreground">{t('onboardingRequestedLead')}</p>
              </div>
            </div>
            {/* Ревью task-6, IMPORTANT-5: этот экран не рисует сайдбар (он
                снаружи AppLayout, как /login и /setup) — без своих кнопок
                единственный выход отсюда был адресной строкой. «На главную» и
                «Позже» дают тот же выход, что и в основном блоке ниже. */}
            <div className="flex flex-col gap-2 pt-1 sm:flex-row sm:justify-between">
              <div className="flex gap-2">
                <Button variant="ghost" onClick={() => navigate('/')}>
                  {t('onboardingGoHome')}
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => laterMutation.mutate()}
                  disabled={laterMutation.isPending}
                >
                  {t('onboardingLater')}
                </Button>
              </div>
              <Button
                onClick={() => checkAgainMutation.mutate()}
                disabled={checkAgainMutation.isPending}
              >
                {checkAgainMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                {t('onboardingCheckAgain')}
              </Button>
            </div>
          </div>
        )}

        {!loading && !loadError && canManage && !connected && !awaitingApproval && (
          <div className="space-y-6">
            <div>
              <h2 className="text-xl font-semibold">{t('onboardingGithubTitle')}</h2>
              <p className="mt-1 text-sm text-muted-foreground">{t('onboardingGithubLead')}</p>
            </div>

            {onDomain ? (
              <>
                {appState === 'not-configured' && (
                  <Button
                    onClick={() => manifestMutation.mutate()}
                    disabled={manifestMutation.isPending}
                  >
                    {manifestMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                    <Github className="h-4 w-4" />
                    {t('onboardingInstallApp')}
                  </Button>
                )}

                {appState === 'not-installed' && status?.slug && (
                  <div className="space-y-2">
                    <p className="text-sm text-muted-foreground">
                      {t('onboardingAppCreatedInstall')}
                    </p>
                    <Button asChild>
                      <a href={githubAppInstallUrl(status.slug)}>{t('onboardingInstallApp')}</a>
                    </Button>
                  </div>
                )}
              </>
            ) : panelUrl === null ? (
              // Ревью task-6, IMPORTANT-4: голый IP (сценарий 2 спеки,
              // мастер без домена, settings.ts §4.1) НЕ пишет `admin_domain`
              // вовсе — это не «панель открыта не с того адреса», это адреса
              // ещё нет вообще. Прежний текст обрывался на двоеточии без
              // ссылки; здесь отдельная подпись и путь в настройки, а не в
              // GitHub, которому подключаться пока некуда.
              <Alert variant="warning">
                <AlertTitle>{t('onboardingNoDomainTitle')}</AlertTitle>
                <AlertDescription className="space-y-2">
                  <p>{t('onboardingNoDomainLead')}</p>
                  <Button asChild variant="outline" size="sm">
                    <Link to="/settings">{t('onboardingOpenSettings')}</Link>
                  </Button>
                </AlertDescription>
              </Alert>
            ) : (
              // Кнопка, которая уйдёт GitHub'у и вернётся 400
              // (`PANEL_DOMAIN_REQUIRED`), здесь не рисуется вовсе — вместо
              // неё объяснение и ссылка на адрес, откуда поток сработает.
              <Alert variant="warning">
                <AlertTitle>{t('onboardingNotOnDomainTitle')}</AlertTitle>
                <AlertDescription className="space-y-2">
                  <p>{t('onboardingNotOnDomainLead')}</p>
                  <a
                    href={panelUrl}
                    className="flex items-center gap-1.5 font-mono text-sm font-medium text-link underline underline-offset-4"
                  >
                    {panelUrl}
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                </AlertDescription>
              </Alert>
            )}

            <details className="rounded-lg border border-border">
              <summary className="cursor-pointer select-none px-4 py-3 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground">
                {t('onboardingPatToggle')}
              </summary>
              <div className="space-y-3 border-t border-border px-4 py-4">
                <div className="space-y-1.5">
                  <Label htmlFor="onboarding-pat">{t('onboardingPatLabel')}</Label>
                  <Input
                    id="onboarding-pat"
                    type="text"
                    // Образец значения — то, что копируют, а не подпись: литерал,
                    // не словарь (правило шапки `platform.ts`/`onboarding.ts`).
                    placeholder="ghp_…"
                    value={patValue}
                    onChange={(e) => {
                      setPatValue(e.target.value);
                      setPatError(null);
                    }}
                    aria-invalid={!!patError}
                    aria-describedby={patError ? 'onboarding-pat-error' : undefined}
                  />
                  <p className="text-xs text-muted-foreground">{t('onboardingPatHint')}</p>
                  {patError && (
                    <p id="onboarding-pat-error" className="text-sm text-status-error">
                      {patError}
                    </p>
                  )}
                </div>
                <Button
                  size="sm"
                  onClick={() => patMutation.mutate(patValue.trim())}
                  disabled={!patValue.trim() || patMutation.isPending}
                >
                  {patMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                  {t('onboardingPatSave')}
                </Button>
              </div>
            </details>

            <div className="flex justify-end pt-1">
              <Button
                variant="ghost"
                onClick={() => laterMutation.mutate()}
                disabled={laterMutation.isPending}
              >
                {t('onboardingLater')}
              </Button>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
