import type { MiddlewareHandler } from 'hono';
import type { DbClient } from '../db/client.js';
import { getClientById } from '../services/client-service.js';

/**
 * Blocks every content operation while the client is still on the password
 * someone else chose for them (`portal_clients.must_change_password`).
 *
 * WHY A GATE AND NOT JUST A UI PROMPT. The provisioned password is delivered
 * over WhatsApp/Telegram (audit H-10) — it is a one-shot credential by
 * construction, and anyone who saw that message can commit to the client's
 * production repository until it is replaced. A frontend-only "please change
 * your password" screen is bypassed by calling the API directly, so the
 * enforcement is here: authenticated, but not authorized to edit anything until
 * `POST /api/auth/password` clears the flag.
 *
 * Mounted on `/api/content/*` only — `/api/me` and the auth routes stay
 * reachable, otherwise the SPA cannot render the very screen that lets the
 * client fix the situation.
 */
export function createPasswordGate(): MiddlewareHandler {
  return async (c, next) => {
    const db = c.get('db') as DbClient;
    const clientId = c.get('clientId') as string | undefined;
    // No clientId means sessionAuth did not run (or let the request through);
    // this middleware is not an authentication check, so it defers rather than
    // inventing a verdict.
    if (!clientId) {
      await next();
      return;
    }

    const client = getClientById(db, clientId);
    if (client?.mustChangePassword) {
      return c.json(
        {
          success: false,
          error: {
            code: 'PASSWORD_CHANGE_REQUIRED',
            message: 'Сначала смените выданный пароль',
          },
        },
        403,
      );
    }

    await next();
  };
}
