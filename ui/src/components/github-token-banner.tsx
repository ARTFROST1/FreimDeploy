import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { AlertCircle } from 'lucide-react';

import { fetchGithubStatus } from '@/api/settings';
import { summarizeGithubToken } from '@/lib/github-token';
import { cn } from '@/lib/utils';
import { t } from '@/i18n';

/**
 * Panel-wide heads-up when GitHub access is broken or about to expire — a dead
 * credential silently breaks commit fetching and deploys everywhere, so this
 * surfaces it outside of Settings too. Renders nothing while loading or when
 * access is fine, so it never blocks or clutters the rest of the app.
 *
 * QA F-7: the whole verdict comes from `summarizeGithubToken`, which since the
 * GitHub App became a first-class credential knows that a missing PAT is not
 * automatically a problem (the App may cover every repository) and that a dead
 * PAT alongside an installed App is a warning, not an outage. Rendering the
 * summary's own text keeps the banner from contradicting the Settings page,
 * which is what a second hardcoded sentence here used to do.
 */
export default function GithubTokenBanner() {
  const { data: status } = useQuery({
    queryKey: ['github-status'],
    queryFn: fetchGithubStatus,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });

  if (!status || !status.configured) return null;

  const summary = summarizeGithubToken(status);
  if (summary.severity !== 'error' && summary.severity !== 'warning') return null;

  const isError = summary.severity === 'error';

  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-2 gap-y-1 border-b px-4 py-2 text-sm lg:px-6',
        // Обе ветки — СОСТОЯНИЕ платформы («доступ к GitHub сломан» /
        // «скоро истечёт»), а не разрушающее действие, поэтому статусные
        // токены обе. Красная ветка раньше стояла на `--destructive`, и в
        // тёмной теме (она у панели по умолчанию) это давало тёмно-бордовый
        // #7f1d1d: текст 1.97:1 к фону, а `bg-destructive/10` поверх чёрного
        // — вообще ничего. Полоса, существующая ради того, чтобы её заметили,
        // была невидима.
        isError
          ? 'border-status-error/30 bg-status-error/10 text-status-error'
          : 'border-status-warning/30 bg-status-warning/10 text-status-warning',
      )}
      role="alert"
    >
      <AlertCircle className="h-4 w-4 shrink-0" />
      <span>
        {summary.text}
        {isError ? t('componentsGithubBannerBroken') : '.'}
      </span>
      <Link to="/settings" className="font-medium underline underline-offset-2">
        {t('componentsGithubBannerUpdate')}
      </Link>
    </div>
  );
}
