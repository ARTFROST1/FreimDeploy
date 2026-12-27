import { api } from './client';
import type { GithubAppStatus, GithubAppRepo, GithubAppManifestState } from '@fd/shared';

export function fetchGithubAppStatus() {
  return api.get<GithubAppStatus>('/api/github-app/status');
}

/** POST /api/github-app/manifest-state — issues the one-time state + the
 * manifest the "Создать GitHub App" button POSTs, as a plain HTML form, to
 * GitHub's own `/settings/apps/new` page. */
export function createGithubAppManifestState() {
  return api.post<GithubAppManifestState>('/api/github-app/manifest-state');
}

export function fetchGithubAppRepos() {
  return api.get<GithubAppRepo[]>('/api/github-app/repos');
}
