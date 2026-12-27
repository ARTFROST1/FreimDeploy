import { api } from './client';

export interface CmsStatus {
  /** unit-файл установлен */
  enabled: boolean;
  /** systemctl is-active */
  active: boolean;
  /** https://cms.<домен> или null (нет домена) */
  url: string | null;
  /** Caddy-реаплай упал (не блокирует включение/выключение) */
  caddyWarning?: string;
  /** Домен платформы задан и роутабелен (не bare IP) */
  platformDomainSet: boolean;
}

export function getCmsStatus() {
  return api.get<CmsStatus>('/api/cms/status');
}

export function enableCms() {
  return api.post<CmsStatus>('/api/cms/enable');
}

export function disableCms() {
  return api.post<CmsStatus>('/api/cms/disable');
}

export interface CmsClient {
  id: string;
  email: string;
  frostdeployProjectId: string;
  siteUrl: string;
  createdAt: string;
  /** Panel-side project name; null when the project has since been deleted. */
  projectName: string | null;
}

export function getCmsClients() {
  return api.get<CmsClient[]>('/api/cms/clients');
}

export function resetClientPassword(id: string) {
  return api.post<{ password: string }>(`/api/cms/clients/${id}/reset-password`);
}

export function deleteCmsClient(id: string) {
  return api.delete<{ deleted: true; warning?: string }>(`/api/cms/clients/${id}`);
}

/** POST /api/cms/restart returns `{ success: true }` with no `data` field. */
export function restartCms() {
  return api.post<undefined>('/api/cms/restart');
}
