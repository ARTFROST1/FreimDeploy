import { serve } from '@hono/node-server';
import { createDb, runMigrations } from './db/client.js';
import { createApp, assertStrongSessionSecret } from './app.js';
import { sweepUploads } from './services/upload-service.js';
import { pruneLoginAttempts } from './services/login-attempt-service.js';

/**
 * Boot entry point. Everything about the HTTP surface lives in ./app.ts — this
 * file only owns process-level concerns (database, boot-time housekeeping,
 * binding the port), so that tests can mount the real app without opening a
 * database or listening on a socket.
 */

const dbPath = process.env.DATABASE_PATH || './portal.db';
const { db } = createDb(dbPath);
runMigrations(db);

// GC sweep for abandoned image uploads (roadmap 2.10) — must never block
// boot: a broken/missing PORTAL_UPLOADS_DIR is fine, the portal just starts
// with nothing to sweep yet.
try {
  sweepUploads(7);
} catch (err) {
  console.warn('sweepUploads failed on boot:', err);
}

// Reclaim abandoned uploads on long-running portals too. `unref` keeps the
// timer from extending shutdown, and each sweep is already best-effort.
const uploadSweepTimer = setInterval(() => sweepUploads(7), 60 * 60 * 1000);
uploadSweepTimer.unref();

// Same idea for the login-attempt journal: drop rows past the decay horizon so
// the table cannot grow without bound on a long-lived host. Never fatal.
try {
  pruneLoginAttempts(db);
} catch (err) {
  console.warn('pruneLoginAttempts failed on boot:', err);
}

// Fail fast, before the socket is open: a placeholder or too-short session
// secret must stop the process, not quietly sign real sessions.
const sessionSecret = assertStrongSessionSecret(process.env.PORTAL_SESSION_SECRET);

const encryptionKey = process.env.PORTAL_ENCRYPTION_KEY;
if (!encryptionKey) throw new Error('PORTAL_ENCRYPTION_KEY environment variable is not set');

const app = createApp({
  db,
  sessionSecret,
  encryptionKey,
  adminToken: process.env.PORTAL_ADMIN_TOKEN,
});

const port = Number(process.env.PORT) || 9100;
const host = process.env.PORTAL_HOST || '127.0.0.1';
serve({ fetch: app.fetch, port, hostname: host });
console.log(`portal listening on ${host}:${port}`);

export default app;
