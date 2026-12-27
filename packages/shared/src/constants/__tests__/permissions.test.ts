import { describe, it, expect } from 'vitest';
import {
  PERMISSIONS,
  ROLES,
  ROLE_PERMISSIONS,
  ROLE_LABELS,
  isRole,
  roleHasPermission,
  permissionsForRole,
} from '../permissions.js';

/**
 * Task П4. These are not "does the map contain what the map contains" tests:
 * each case pins a decision that a future edit could quietly reverse, and every
 * one of them is a privilege boundary on a panel that holds root over SSH.
 */
describe('roles and permissions', () => {
  it('owner holds every permission', () => {
    expect([...ROLE_PERMISSIONS.owner].sort()).toEqual([...PERMISSIONS].sort());
  });

  it('admin holds everything EXCEPT manage_users', () => {
    // An admin who can create accounts is a second owner, and one who can read
    // the audit trail is watching the log that watches them.
    expect(roleHasPermission('admin', 'manage_users')).toBe(false);
    for (const perm of PERMISSIONS) {
      if (perm === 'manage_users') continue;
      expect(roleHasPermission('admin', perm)).toBe(true);
    }
  });

  it('operator may look and deploy, nothing else', () => {
    expect(roleHasPermission('operator', 'view')).toBe(true);
    expect(roleHasPermission('operator', 'deploy')).toBe(true);
    expect(roleHasPermission('operator', 'manage_projects')).toBe(false);
    expect(roleHasPermission('operator', 'manage_servers')).toBe(false);
    expect(roleHasPermission('operator', 'manage_settings')).toBe(false);
    expect(roleHasPermission('operator', 'manage_users')).toBe(false);
  });

  it('every role can at least view — otherwise it has no usable panel', () => {
    for (const role of ROLES) expect(roleHasPermission(role, 'view')).toBe(true);
  });

  it('an unknown role holds NOTHING (fail closed)', () => {
    // A role string arriving from a restored database of a newer panel must not
    // fall through to "allowed" — the check is a gate, not a hint.
    expect(roleHasPermission('superuser', 'view')).toBe(false);
    expect(roleHasPermission('', 'deploy')).toBe(false);
    expect(permissionsForRole('superuser')).toEqual([]);
    expect(isRole('superuser')).toBe(false);
  });

  it('permissionsForRole returns a copy, not the shared array', () => {
    const list = permissionsForRole('operator');
    list.push('manage_users');
    expect(roleHasPermission('operator', 'manage_users')).toBe(false);
  });

  it('every role has a Russian label for the UI', () => {
    for (const role of ROLES) expect(ROLE_LABELS[role]).toMatch(/[А-Яа-я]/);
  });
});
