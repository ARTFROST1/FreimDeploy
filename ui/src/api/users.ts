import { api } from './client';
import type { PanelUser, AuditEntry, CreateUserInput, UpdateUserInput } from '@fd/shared';

/**
 * Accounts and the audit trail (task П4). Both subtrees sit behind
 * `manage_users` server-side, so every call here 403s for a non-owner — the
 * page is hidden from the navigation for the same reason, and the two agree
 * because both read `permissionsForRole` from `@fd/shared`.
 */

export function listUsers() {
  return api.get<{ users: PanelUser[] }>('/api/users');
}

/**
 * Create an account. The one-time password comes back ONCE and is never
 * retrievable again — the UI must show it before the dialog closes.
 */
export function createUser(data: CreateUserInput) {
  return api.post<{ user: PanelUser; oneTimePassword: string }>('/api/users', data);
}

export function updateUser(id: string, data: UpdateUserInput) {
  return api.patch<{ user: PanelUser }>(`/api/users/${id}`, data);
}

export function resetUserPassword(id: string) {
  return api.post<{ oneTimePassword: string }>(`/api/users/${id}/reset-password`);
}

export function deleteUser(id: string) {
  return api.delete<{ deleted: boolean }>(`/api/users/${id}`);
}

export function listAudit(params: { limit?: number; event?: string } = {}) {
  const search = new URLSearchParams();
  if (params.limit) search.set('limit', String(params.limit));
  if (params.event) search.set('event', params.event);
  const qs = search.toString();
  return api.get<{ entries: AuditEntry[]; events: string[] }>(`/api/audit${qs ? `?${qs}` : ''}`);
}
