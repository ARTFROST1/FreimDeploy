import type { GithubAppStatus } from '@fd/shared';

/**
 * The three states `/settings/github` renders (task П3 requirement 5):
 *  - `not-configured` — no App has ever been created via the manifest flow.
 *  - `not-installed`  — App created, but the owner hasn't installed it yet.
 *  - `installed`      — ready to use, `installationId` set.
 */
export type GithubAppState = 'not-configured' | 'not-installed' | 'installed';

export function githubAppState(status: GithubAppStatus | undefined | null): GithubAppState {
  if (!status || !status.configured) return 'not-configured';
  if (!status.installed) return 'not-installed';
  return 'installed';
}

/** `https://github.com/apps/<slug>/installations/new` — the URL the "Install"
 * button sends the owner's browser to (a real page navigation, not fetch). */
export function githubAppInstallUrl(slug: string): string {
  return `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;
}

/** Maps the callback redirect's query params to a toast message, or null when
 * nothing needs announcing. Pure so the param-parsing can be unit-tested
 * without mounting the page. */
export function githubAppCallbackNotice(
  params: URLSearchParams,
): { kind: 'success' | 'error'; text: string } | null {
  if (params.get('installed') === '1') {
    return { kind: 'success', text: 'GitHub App установлено' };
  }
  if (params.get('installRequested') === '1') {
    return { kind: 'success', text: 'Запрос на установку отправлен администратору организации' };
  }
  const error = params.get('error');
  if (error === 'state') {
    return { kind: 'error', text: 'Ссылка устарела или уже использована — начните заново' };
  }
  if (error === 'exchange') {
    return { kind: 'error', text: 'Не удалось получить данные приложения от GitHub' };
  }
  if (error === 'install') {
    return { kind: 'error', text: 'Не удалось подтвердить установку — попробуйте снова' };
  }
  return null;
}
