import type { Permission, Role } from '../constants/permissions.js';

/**
 * A panel account as the API hands it out (task П4).
 *
 * A deliberate SUBSET of the `users` row: `passwordHash`, `totpSecretEnc`,
 * `totpRecoveryCodes` and the second-factor lockout counters never leave the
 * server — not even to the owner's own browser, and not even masked. There is
 * no screen that needs them and no way to un-leak them.
 */
export interface PanelUser {
  id: string;
  username: string;
  displayName: string | null;
  /**
   * `string`, not `Role` (task П4, review M4). A database restored from a newer
   * panel can carry a role this build has never heard of, and the API reports
   * what is actually stored rather than quietly rounding it to something
   * familiar. `roleHasPermission` fails closed on anything unknown, and the UI's
   * `roleLabel` shows the raw value.
   */
  role: string;
  disabled: boolean;
  /** Whether a second factor is enrolled — a status flag, not the secret. */
  totpEnabled: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

/** Who the caller is, as `GET /api/auth/check` reports it. */
export interface CurrentUser {
  id: string;
  username: string;
  displayName: string | null;
  role: Role;
  permissions: Permission[];
}

/** One row of the audit trail. `details` is already-parsed JSON, never secrets. */
export interface AuditEntry {
  id: string;
  ts: string;
  userId: string | null;
  username: string;
  event: string;
  ip: string | null;
  details: Record<string, unknown> | null;
}
