/**
 * Roles and permissions for the panel (task П4).
 *
 * Deliberately a FLAT map, not a resource×action matrix. The donor pattern is
 * dokploy's `withPermission` (Apache-2.0:
 * packages/server/src/lib/access-control.ts + apps/dokploy/server/api/trpc.ts),
 * but its statement matrix exists to feed custom roles, which this panel does
 * not have and does not want: a self-hosted deploy tool with three kinds of
 * people in it (the owner, a co-admin, a deploy operator) is better served by
 * six permissions everyone can hold in their head than by a grid nobody audits.
 *
 * The security value is entirely in `manage_servers` and `manage_users` being
 * separable from `deploy`: a login to this panel is root over SSH on every
 * managed server, so "let the junior redeploy the site" must not also mean
 * "let the junior add a server and hand it credentials".
 */
export const PERMISSIONS = [
  /** Read anything the panel shows: projects, deploys, servers, logs, settings page. */
  'view',
  /** Trigger and cancel deploys of existing projects. */
  'deploy',
  /** Create/edit/delete projects, services, domains, env variables, webhook secrets. */
  'manage_projects',
  /** Add/edit/remove servers, SSH keys, backup provisioning and restores. */
  'manage_servers',
  /** Panel-wide settings: platform domain, GitHub App/PAT, mTLS, IP allowlist. */
  'manage_settings',
  /** Accounts and the audit trail. */
  'manage_users',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const ROLES = ['owner', 'admin', 'operator'] as const;
export type Role = (typeof ROLES)[number];

/**
 * `owner` — everything, and the only role that can touch accounts.
 * `admin`  — everything operational, but cannot create accounts or read the
 *            audit trail: otherwise "admin" is just a second owner and the
 *            trail can be edited by the people it watches.
 * `operator` — look and deploy. Nothing that changes what gets deployed, where,
 *            or by whom.
 */
export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  owner: PERMISSIONS,
  admin: ['view', 'deploy', 'manage_projects', 'manage_servers', 'manage_settings'],
  operator: ['view', 'deploy'],
};

export const ROLE_LABELS: Record<Role, string> = {
  owner: 'Владелец',
  admin: 'Администратор',
  operator: 'Оператор',
};

export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  owner: 'Полный доступ, включая аккаунты и журнал действий',
  admin: 'Проекты, серверы и настройки — без управления аккаунтами',
  operator: 'Просмотр и запуск деплоев',
};

export function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}

/**
 * The single authority on "may this role do this". Both the server middleware
 * (`server/src/middleware/permissions.ts`) and the UI read it, so a button the
 * UI hides is exactly a request the server refuses — no second table to drift.
 */
export function roleHasPermission(role: string, permission: Permission): boolean {
  if (!isRole(role)) return false;
  return ROLE_PERMISSIONS[role].includes(permission);
}

/** Every permission a role holds — for `GET /api/auth/check`'s payload. */
export function permissionsForRole(role: string): Permission[] {
  return isRole(role) ? [...ROLE_PERMISSIONS[role]] : [];
}
