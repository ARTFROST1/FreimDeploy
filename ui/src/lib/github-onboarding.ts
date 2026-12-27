import type { GithubOnboardingState } from '@fd/shared';

/**
 * Determines whether to redirect to GitHub onboarding (спека §5).
 *
 * Redirects ONLY when:
 * - Onboarding state is "pending" (not dismissed, not done, and status is loaded)
 * - User has manage_settings permission
 * - Current page is "/" or "/projects/new" (allows settings/servers access for DNS fixes)
 *
 * Returns null when status is still loading (undefined) to prevent redirect flicker.
 */
export function onboardingRedirect(input: {
  onboarding: GithubOnboardingState | undefined;
  canManage: boolean;
  pathname: string;
}): '/welcome/github' | null {
  const { onboarding, canManage, pathname } = input;

  // No redirect when status is still loading (undefined = null in the query state)
  if (onboarding === undefined) return null;

  // Only pending state triggers the redirect
  if (onboarding !== 'pending') return null;

  // Only the owner (manage_settings) gets redirected
  if (!canManage) return null;

  // Only on "/" and "/projects/new" — settings/servers must stay accessible
  if (pathname === '/' || pathname === '/projects/new') {
    return '/welcome/github';
  }

  return null;
}

/**
 * Checks if a URL origin matches the panel's origin (спека §5).
 *
 * Compares scheme + host + port in a case-insensitive manner, ignoring trailing
 * slashes. Used to ensure the onboarding screen is only shown when the user is
 * accessing the panel from its configured URL, not from a tunnel or IP.
 *
 * @param panelUrl The panel's configured URL (from settings)
 * @param currentOrigin The browser's current origin (window.location.origin)
 * @returns true if origins match (case-insensitive), false if either is invalid
 */
export function originMatchesPanel(
  panelUrl: string | null | undefined,
  currentOrigin: string,
): boolean {
  // Invalid inputs return false
  if (!panelUrl) return false;

  try {
    const panelOrigin = new URL(panelUrl).origin.toLowerCase();
    const currentOriginLower = currentOrigin.toLowerCase();
    return panelOrigin === currentOriginLower;
  } catch {
    // Invalid URL in either parameter
    return false;
  }
}
