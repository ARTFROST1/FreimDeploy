import { Hono, type Context } from 'hono';
import { zValidator } from '../lib/validator.js';
import type { DbClient } from '@fd/db';
import { createUserSchema, updateUserSchema } from '@fd/shared';
import { getClientIp } from '../middleware/ip-whitelist.js';
import { requirePermission, requireUser } from '../middleware/permissions.js';
import {
  createUser,
  deleteUser,
  countOwners,
  getUserById,
  listUsers,
  toPanelUser,
  updateUser,
  UsernameTakenError,
  generateOneTimePassword,
  setUserPassword,
} from '../services/user-service.js';
import { revokeSessionsForUser } from '../services/session-service.js';
import { recordAudit, AUDIT_EVENTS, listAuditForUser } from '../services/audit-service.js';

/**
 * Account management (task П4). Every route behind `manage_users`, which only
 * the owner role holds.
 *
 * The invariants that are not obvious from the handlers:
 *
 *  - **Passwords are never chosen by the creator.** Creating an account and
 *    resetting one both generate a one-time password server-side and show it
 *    exactly once (the UX the CMS portal's «Выдать доступ» already uses). An
 *    admin who picks the password also knows it, so "create a user" would
 *    silently be "create a user I can impersonate".
 *  - **The last owner is undeletable and undemotable.** Losing the only account
 *    that can manage accounts is unrecoverable from inside the panel: nobody
 *    left can create a replacement. Same reason disabling it is refused.
 *  - **Disabling revokes sessions immediately.** Otherwise "revoke access"
 *    leaves a live 24-hour cookie behind, and the person you just removed keeps
 *    root over SSH on every managed server until it expires.
 */

type Env = {
  Variables: {
    db: DbClient;
  };
};

const app = new Hono<Env>();

app.use('*', requirePermission('manage_users'));

app.get('/', (c) => {
  return c.json({ success: true, data: { users: listUsers(c.get('db')) } });
});

app.post('/', zValidator('json', createUserSchema), async (c) => {
  const db = c.get('db');
  const me = requireUser(c);
  const { username, displayName, role } = c.req.valid('json');

  try {
    const { user, oneTimePassword } = await createUser(db, { username, displayName, role });
    recordAudit(db, {
      event: AUDIT_EVENTS.userCreated,
      userId: me.id,
      username: me.username,
      ip: getClientIp(c),
      details: { target: user.username, role: user.role },
    });
    // Shown once, never again — only the hash is kept.
    return c.json({ success: true, data: { user, oneTimePassword } }, 201);
  } catch (err) {
    if (err instanceof UsernameTakenError) {
      return c.json({ success: false, error: { code: 'CONFLICT', message: err.message } }, 409);
    }
    throw err;
  }
});

app.get('/:id', (c) => {
  const db = c.get('db');
  const row = getUserById(db, c.req.param('id'));
  if (!row) return notFound(c);
  return c.json({
    success: true,
    data: { user: toPanelUser(row), recentActivity: listAuditForUser(db, row.id, 50) },
  });
});

app.patch('/:id', zValidator('json', updateUserSchema), (c) => {
  const db = c.get('db');
  const me = requireUser(c);
  const id = c.req.param('id');
  const target = getUserById(db, id);
  if (!target) return notFound(c);

  const patch = c.req.valid('json');

  // The last owner must stay an owner, and must stay enabled. Both checks look
  // at the same fact from two directions: if this row goes, no account can
  // manage accounts, and the panel becomes unadministrable from inside.
  const lastOwner = target.role === 'owner' && countOwners(db) <= 1;
  if (lastOwner && patch.role !== undefined && patch.role !== 'owner') {
    return refuseLastOwner(c, 'сменить роль последнего владельца');
  }
  if (lastOwner && patch.disabled === true) {
    return refuseLastOwner(c, 'отключить последнего владельца');
  }
  if (target.id === me.id && patch.disabled === true) {
    return c.json(
      {
        success: false,
        error: { code: 'BAD_REQUEST', message: 'Нельзя отключить собственный аккаунт' },
      },
      400,
    );
  }

  const updated = updateUser(db, id, patch);
  if (!updated) return notFound(c);

  if (patch.disabled === true) {
    // Immediate, not at next login.
    revokeSessionsForUser(db, updated.id);
  }

  recordAudit(db, {
    event: patch.disabled === true ? AUDIT_EVENTS.userDisabled : AUDIT_EVENTS.userUpdated,
    userId: me.id,
    username: me.username,
    ip: getClientIp(c),
    details: {
      target: updated.username,
      role: patch.role ?? undefined,
      disabled: patch.disabled ?? undefined,
    },
  });

  return c.json({ success: true, data: { user: toPanelUser(updated) } });
});

/**
 * Re-issue a one-time password. The account's other sessions die with it: a
 * password reset that leaves the old cookies alive resets nothing an attacker
 * already holds.
 */
app.post('/:id/reset-password', async (c) => {
  const db = c.get('db');
  const me = requireUser(c);
  const target = getUserById(db, c.req.param('id'));
  if (!target) return notFound(c);

  const oneTimePassword = generateOneTimePassword();
  await setUserPassword(db, target.id, oneTimePassword);
  revokeSessionsForUser(db, target.id);

  recordAudit(db, {
    event: AUDIT_EVENTS.userPasswordReset,
    userId: me.id,
    username: me.username,
    ip: getClientIp(c),
    details: { target: target.username },
  });

  return c.json({ success: true, data: { oneTimePassword } });
});

app.delete('/:id', (c) => {
  const db = c.get('db');
  const me = requireUser(c);
  const target = getUserById(db, c.req.param('id'));
  if (!target) return notFound(c);

  if (target.role === 'owner' && countOwners(db) <= 1) {
    return refuseLastOwner(c, 'удалить последнего владельца');
  }
  if (target.id === me.id) {
    return c.json(
      {
        success: false,
        error: { code: 'BAD_REQUEST', message: 'Нельзя удалить собственный аккаунт' },
      },
      400,
    );
  }

  // Sessions cascade with the row (schema `on delete cascade`); the audit trail
  // does not (`on delete set null` plus the denormalised username).
  deleteUser(db, target.id);
  recordAudit(db, {
    event: AUDIT_EVENTS.userDeleted,
    userId: me.id,
    username: me.username,
    ip: getClientIp(c),
    details: { target: target.username, role: target.role },
  });

  return c.json({ success: true, data: { deleted: true } });
});

function notFound(c: Context) {
  return c.json(
    { success: false, error: { code: 'NOT_FOUND', message: 'Пользователь не найден' } },
    404,
  );
}

function refuseLastOwner(c: Context, what: string) {
  return c.json(
    {
      success: false,
      error: {
        code: 'BAD_REQUEST',
        message: `Нельзя ${what} — панелью станет некому управлять. Сначала назначьте второго владельца.`,
      },
    },
    400,
  );
}

export default app;
