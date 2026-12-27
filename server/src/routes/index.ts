import { Hono } from 'hono';
import type { DbClient } from '@fd/db';
import type { Database as SqliteDatabase } from 'better-sqlite3';

import authRoutes from './auth.js';
import settingsRoutes from './settings.js';
import { createProjectsRouter } from './projects.js';
import { createDeploysRouter } from './deploys.js';
import { createDatabasesRouter } from './databases.js';
import systemRoutes from './system.js';
import { createBackupsRouter } from './backups.js';
import serversRoutes from './servers.js';
import { createPortalRouter } from './portal.js';
import cmsRoutes from './cms.js';
import { createWebhooksRouter } from './webhooks.js';
import { createGithubAppRouter } from './github-app.js';
import usersRoutes from './users.js';
import auditRoutes from './audit.js';
import type { WorkerRuntime } from '../queue/worker-bootstrap.js';

type Env = {
  Variables: {
    db: DbClient;
    sqlite: SqliteDatabase;
  };
};

export function createApi(runtime: WorkerRuntime) {
  const api = new Hono<Env>();

  api.route('/auth', authRoutes);
  api.route('/settings', settingsRoutes);
  api.route('/projects', createProjectsRouter(runtime));
  api.route('/projects', createDeploysRouter(runtime));
  // Task П6: `/api/projects/:id/database` — same mount point, own file.
  api.route('/projects', createDatabasesRouter());
  api.route('/system', systemRoutes);
  api.route('/backups', createBackupsRouter(runtime));
  api.route('/servers', serversRoutes);
  api.route('/portal', createPortalRouter(runtime));
  api.route('/cms', cmsRoutes);
  api.route('/webhooks', createWebhooksRouter(runtime));
  api.route('/github-app', createGithubAppRouter());
  // Task П4: accounts and the audit trail, both behind `manage_users`.
  api.route('/users', usersRoutes);
  api.route('/audit', auditRoutes);

  return api;
}
