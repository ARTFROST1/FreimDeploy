import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Github, Eye, EyeOff, Loader2, CheckCircle2, AlertCircle, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { confirmAction } from '@/components/confirm-dialog';
import { submitManifestForm } from '@/lib/github-app-manifest-form';
import { mutationErrorText } from '@/lib/mutation-error';
import { CardSkeleton } from '@/components/settings-card-skeleton';

import {
  fetchSettings,
  updateSettings,
  fetchGithubStatus,
  revealGithubPat,
  clearGithubPat,
} from '@/api/settings';
import type { GithubTokenValidation } from '@/api/settings';
import { summarizeGithubToken } from '@/lib/github-token';
import { secretEditLabel, secretFieldLabel, secretSubmitLabel } from '@/lib/secret-field';
import { cn } from '@/lib/utils';
import { ru, t } from '@/i18n';

import {
  fetchGithubAppStatus,
  createGithubAppManifestState,
  fetchGithubAppRepos,
} from '@/api/github-app';
import type { GithubAppRepo } from '@fd/shared';
import {
  githubAppState,
  githubAppInstallUrl,
  githubAppCallbackNotice,
} from '@/lib/github-app-status';

import {
  Button,
  Input,
  Label,
  Card,
  CardHeader,
  CardContent,
  CardTitle,
  CardDescription,
  Separator,
  Alert,
  AlertTitle,
  AlertDescription,
  Skeleton,
} from '@fd/uikit';

// ---------------------------------------------------------------------------
// GitHub section
// ---------------------------------------------------------------------------

export function GitHubSection() {
  const queryClient = useQueryClient();
  const { isLoading } = useQuery({
    queryKey: ['settings'],
    queryFn: fetchSettings,
  });

  const { data: githubStatus } = useQuery({
    queryKey: ['github-status'],
    queryFn: fetchGithubStatus,
  });

  const [editing, setEditing] = useState(false);
  const [patValue, setPatValue] = useState('');
  const [saveResult, setSaveResult] = useState<GithubTokenValidation | null>(null);
  /**
   * QA F-8: the eye used to toggle between the mask `GET /api/settings` returns
   * and a locally re-masked copy of that same mask — it could never reveal
   * anything, because the plaintext never leaves the server unasked. Same
   * pattern as the project env editor: fetch the ONE secret on demand, hold it
   * in component state only, drop it on hide/save/clear.
   */
  const [revealed, setRevealed] = useState<string | null>(null);

  const patStored = githubStatus?.pat?.configured ?? githubStatus?.configured ?? false;

  const invalidateGithub = () => {
    queryClient.invalidateQueries({ queryKey: ['settings'] });
    queryClient.invalidateQueries({ queryKey: ['github-status'] });
  };

  const revealMutation = useMutation({
    mutationFn: revealGithubPat,
    onSuccess: (data) => setRevealed(data.value),
    // Инвариант 12: отказ несёт причину — «GitHub-токен не задан» (404) или
    // нехватку права `manage_settings` (403). Оба полезнее заглушки.
    onError: (err) => toast.error(mutationErrorText(err, t('platformSettingsPatRevealFailed'))),
  });

  const mutation = useMutation({
    mutationFn: (github_pat: string) => updateSettings({ github_pat }),
    onSuccess: (data) => {
      invalidateGithub();
      toast.success(t('platformSettingsPatUpdated'));
      setEditing(false);
      setPatValue('');
      setRevealed(null);
      setSaveResult(data.githubToken ?? null);
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformSettingsPatUpdateFailed'))),
  });

  // QA F-9: the field only ever accepted a new value, so a token could be
  // replaced but never removed — an owner who moved to a GitHub App had no way
  // to stop storing a static credential with access to every repository.
  const clearMutation = useMutation({
    mutationFn: clearGithubPat,
    onSuccess: () => {
      invalidateGithub();
      toast.success(t('platformSettingsPatCleared'));
      setEditing(false);
      setPatValue('');
      setRevealed(null);
      setSaveResult(null);
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformSettingsPatClearFailed'))),
  });

  const handleSave = () => {
    if (!patValue.trim()) return;
    setSaveResult(null);
    mutation.mutate(patValue.trim());
  };

  const handleClear = async () => {
    // QA F-5: подтверждения панели рисует ConfirmDialog, а не алерт браузера.
    // Здесь диалог нельзя отрендерить по месту (обработчик живёт в секции без
    // своего состояния диалога), поэтому — императивный `confirmAction`.
    const ok = await confirmAction({
      title: t('platformSettingsPatClearTitle'),
      description: t('platformSettingsPatClearHint'),
      confirmText: t('commonDelete'),
    });
    if (!ok) return;
    clearMutation.mutate();
  };

  const toggleReveal = () => {
    if (revealed !== null) {
      setRevealed(null);
      return;
    }
    if (!revealMutation.isPending) revealMutation.mutate();
  };

  if (isLoading) {
    return <CardSkeleton />;
  }

  const statusSummary = githubStatus ? summarizeGithubToken(githubStatus) : null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Github className="size-4" />
          {t('platformSettingsGithubTitle')}
        </CardTitle>
        <CardDescription>{t('platformSettingsGithubHint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!editing ? (
          <div className="flex items-center gap-3">
            <code className="flex-1 overflow-x-auto rounded-md border border-input bg-muted/50 px-3 py-2 font-mono text-sm">
              {revealed ?? (patStored ? '••••••••' : '—')}
            </code>
            <Button
              variant="ghost"
              size="icon"
              disabled={!patStored || revealMutation.isPending}
              onClick={toggleReveal}
              aria-label={
                revealed ? t('platformSettingsHideToken') : t('platformSettingsShowToken')
              }
            >
              {revealMutation.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : revealed ? (
                <EyeOff className="h-4 w-4" />
              ) : (
                <Eye className="h-4 w-4" />
              )}
            </Button>
            {/*
              QA F-16: у пустого поля нечего «изменить» — там добавляют.
              Токен необязателен (репозитории установки GitHub App ходят без
              него), поэтому прочерк здесь — нормальное состояние, а не
              «что-то сломалось», и подпись обязана его отражать.
            */}
            <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
              {secretEditLabel(patStored)}
            </Button>
            {patStored && (
              <Button
                variant="ghost"
                size="icon"
                disabled={clearMutation.isPending}
                onClick={handleClear}
                aria-label={t('platformSettingsDeleteToken')}
              >
                {clearMutation.isPending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Trash2 className="h-4 w-4 text-destructive-text" />
                )}
              </Button>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="pat">
                {secretFieldLabel(patStored, t('platformSettingsPatNoun'))}
              </Label>
              <Input
                id="pat"
                type="text"
                placeholder={t('platformSettingsPatPlaceholder')}
                value={patValue}
                onChange={(e) => setPatValue(e.target.value)}
                autoFocus
              />
            </div>
            <div className="flex gap-2">
              <Button
                size="sm"
                disabled={!patValue.trim() || mutation.isPending}
                onClick={handleSave}
              >
                {mutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                {secretSubmitLabel(patStored, t('platformSettingsPatShort'))}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setEditing(false);
                  setPatValue('');
                }}
              >
                {t('commonCancel')}
              </Button>
            </div>
          </div>
        )}

        {/* Save feedback — reflects the live validation the server ran right
            after this specific save, before the status query below settles. */}
        {saveResult && (
          <div
            className={cn(
              'flex items-start gap-2 text-sm',
              // Состояние проверки, а не разрушающее действие: тон в паре с
              // `text-status-success` соседней ветки.
              saveResult.valid ? 'text-status-success' : 'text-status-error',
            )}
          >
            {saveResult.valid ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
            ) : (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            )}
            {saveResult.valid ? (
              <span>
                {t('platformSettingsTokenAccepted')}
                {saveResult.expiresAt &&
                  ru.platformSettingsTokenExtra(
                    summarizeGithubToken({ valid: true, expiresAt: saveResult.expiresAt }).text,
                  )}
              </span>
            ) : (
              <span>{t('platformSettingsTokenRejected')}</span>
            )}
          </div>
        )}

        {/* Current GitHub access health (App + PAT), independent of any
            just-performed save. */}
        {!saveResult && statusSummary && (
          <div
            className={cn(
              'flex items-center gap-2 text-sm',
              statusSummary.severity === 'error' && 'text-status-error',
              statusSummary.severity === 'warning' && 'text-status-warning',
              statusSummary.severity === 'ok' && 'text-status-success',
              statusSummary.severity === 'none' && 'text-muted-foreground',
            )}
          >
            {statusSummary.severity === 'error' && <AlertCircle className="h-4 w-4 shrink-0" />}
            {statusSummary.severity === 'ok' && <CheckCircle2 className="h-4 w-4 shrink-0" />}
            <span>{statusSummary.text}</span>
          </div>
        )}

        <Separator />

        {/* GitHub App (task П3, ROADMAP §4.1). QA F-10: the old line promised
            «узкий доступ, per-repo вместо общего PAT» — both halves untrue. The
            scope is whatever the owner ticks at install time (often "all
            repositories"), and the App does not replace the PAT: repositories
            outside the installation still fall back to it. */}
        <GithubAppCard />
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// GitHub App card (merged into GitHubSection under the separator, задача 2.4)
// ---------------------------------------------------------------------------

function GithubAppCard() {
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();

  // Runs once on mount: the callback routes (GET /api/github-app/callback,
  // /install-callback) redirect the browser BACK here with a query param
  // instead of a JSON response — translate that into a toast, then clean the
  // URL so a refresh doesn't re-announce it.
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

  const { data: status, isLoading } = useQuery({
    queryKey: ['github-app-status'],
    queryFn: fetchGithubAppStatus,
  });

  const manifestMutation = useMutation({
    mutationFn: createGithubAppManifestState,
    onSuccess: (data) => submitManifestForm(data.createUrl, data.manifest),
    // Инвариант 12: `GITHUB_APP_ERROR` несёт ответ GitHub — без него владелец
    // читает отказ регистрации манифеста как поломку панели.
    onError: (err) => toast.error(mutationErrorText(err, t('platformGithubAppManifestFailed'))),
  });

  const [repos, setRepos] = useState<GithubAppRepo[] | null>(null);
  const reposMutation = useMutation({
    mutationFn: fetchGithubAppRepos,
    onSuccess: (data) => setRepos(data),
    onError: (err) => toast.error(mutationErrorText(err, t('platformGithubAppReposFailed'))),
  });

  const state = githubAppState(status);

  if (isLoading) {
    return <Skeleton className="h-16 w-full" />;
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 text-sm font-medium">
        <Github className="size-4" />
        {state === 'installed' && status?.slug ? status.slug : t('platformGithubAppTitle')}
      </div>
      <p className="text-sm text-muted-foreground">
        {state === 'not-configured' && t('platformGithubAppStateNotConfigured')}
        {state === 'not-installed' && t('platformGithubAppStateNotInstalled')}
        {state === 'installed' &&
          ru.platformGithubAppStateInstalled(status?.appId, status?.installationId)}
      </p>

      {/* ROADMAP §6.20а, инвариант 8: регистрация и установка приложения
          закрыты на сервере правом `manage_settings` (`POST /manifest-state`
          и оба колбэка). До финального ревью здесь ещё стояла своя проверка
          `canManage` для тех, кому нельзя управлять, — мёртвая ветка: вся
          эта карточка уже сидит внутри `GitHubSection`, которую
          `platform-settings.tsx` рендерит только под `platformWide`
          (`can(user, 'manage_settings')`), так что `!canManage` внутри
          карточки не наступало никогда. Оператор, который раньше видел эту
          карточку на отдельной `/settings/github`, теперь её вообще не
          видит — см. `docs/map/ui.md`. */}
      {state === 'not-configured' && (
        <Button onClick={() => manifestMutation.mutate()} disabled={manifestMutation.isPending}>
          {manifestMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
          {t('platformGithubAppCreate')}
        </Button>
      )}

      {state === 'not-installed' && status?.slug && (
        <Button asChild>
          <a href={githubAppInstallUrl(status.slug)}>{t('platformGithubAppInstall')}</a>
        </Button>
      )}

      {state === 'installed' && (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="outline"
              size="sm"
              onClick={() => reposMutation.mutate()}
              disabled={reposMutation.isPending}
            >
              {reposMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('platformGithubAppCheckAccess')}
            </Button>
            {repos && (
              <span className="text-sm text-muted-foreground">
                {ru.platformGithubAppRepoCount(repos.length)}
              </span>
            )}
          </div>

          {repos && repos.length > 0 && (
            <ul className="max-h-48 space-y-1 overflow-y-auto text-sm">
              {repos.map((repo) => (
                <li key={repo.id} className="font-mono text-xs text-muted-foreground">
                  {repo.fullName}
                </li>
              ))}
            </ul>
          )}

          <Alert>
            <AlertTitle>{t('platformGithubAppPatTitle')}</AlertTitle>
            {/* Имя файла-контракта передаётся аргументом, а не лежит в
                словаре: перевести его вместе с фразой — сломать деплой
                (рамка `AGENTS.md`). */}
            <AlertDescription>{ru.platformGithubAppPatNote('frostdeploy.json')}</AlertDescription>
          </Alert>
        </>
      )}
    </div>
  );
}
