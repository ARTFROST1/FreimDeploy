import { Hono, type Context } from 'hono';
import { BRAND_NAME } from '@fd/shared';
import { inlineScriptHashes } from '@fd/shared/csp';
import { spaCacheControl } from '@fd/shared/http';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import {
  createDb,
  runMigrations,
  commitRestore,
  rollbackRestore,
  servers,
  type DbClient,
} from '@fd/db';
import { eq } from 'drizzle-orm';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import { secureHeaders } from 'hono/secure-headers';
import { errorHandler } from './middleware/error-handler.js';
import { loggerMiddleware } from './middleware/logger.js';
import { authMiddleware } from './middleware/auth.js';
import { ipWhitelistMiddleware } from './middleware/ip-whitelist.js';
import { createRateLimit, onlyForMethod } from './middleware/rate-limit.js';
import { csrfProtection } from './middleware/csrf.js';
import { createApi } from './routes/index.js';
import { panelDbPath } from './lib/db-path.js';
import { clearPendingRestoreKey, recordRestoreFailure } from './lib/restore-report.js';
import { initWorker } from './queue/worker-bootstrap.js';
import { scheduleS3Backup } from './services/s3-backup-service.js';
import { scheduleAutoBackup } from './services/backup-service.js';
import {
  scheduleBackups,
  schedulePrune,
  scheduleDrill,
  scheduleCheck,
  scheduleHealthChecks,
} from './services/backup-scheduler.js';
import { scheduleTraffic } from './services/traffic-scheduler.js';
import { scheduleServerHealth } from './services/server-health-scheduler.js';
import { scheduleSelfUpdate } from './services/self-update-scheduler.js';
import { scheduleRepoIdentityBackfill } from './services/github-repo-lookup.js';
import { scheduleGithubAppWebhookSync } from './services/github-app-webhook-sync.js';
import { applyServerCaddyConfig, panelDomainSite } from './services/caddy-service.js';
import { makePrivateKeyResolver } from './services/ssh-key-service.js';
import { panelProxySecret, proxyAuthEnforced } from './security/proxy-auth.js';

type Env = {
  Variables: {
    db: DbClient;
    sqlite: SqliteDatabase;
  };
};

const app = new Hono<Env>();

// Database initialization. The path comes from lib/db-path.ts, which the
// restore route reads too — the two MUST agree or a staged restore lands beside
// a database nobody opens.
const dbPath = panelDbPath();
const { db, sqlite } = createDb(dbPath);

// Apply pending migrations on boot: a fresh install starts with an empty DB and
// every update pulls new migrations. Idempotent when already up to date.
//
// Wrapped, because this line runs on a database that may have just been
// replaced by a restore. An old backup whose migrations throw would otherwise
// crash the process at import time, and `Restart=on-failure` would spin it
// forever — with the original database already gone.
try {
  runMigrations(db);
  const { archived, kept } = commitRestore(dbPath);
  if (archived) {
    // §6.5: ключ ожидающего восстановления снимается и на УСПЕШНОМ пути. В
    // живой базе он теперь может быть только унаследованным из самого снимка —
    // см. clearPendingRestoreKey.
    clearPendingRestoreKey(db);
    // The way back, named out loud. Migrations passing proves the schema, not
    // that this was the right snapshot — a database from a NEWER panel, or one
    // restored under a different ENCRYPTION_KEY, migrates in perfect silence.
    console.log(
      `[restore] restored database is live and migrated. The database it replaced is kept at ` +
        `${archived} (${String(kept.length)} archived copies retained). If the restore turns out ` +
        `to be the wrong one: stop the panel, move that file over ${dbPath}, start it again.`,
    );
  }
} catch (err) {
  sqlite.close();
  if (rollbackRestore(dbPath)) {
    console.error(
      '[restore] migrations failed on the restored database; rolled back to the previous one. ' +
        'The restored snapshot is probably newer than this panel version.',
      err,
    );
    // Rolling back leaves no trace the operator can see: the UI was told the
    // restore had started and the panel simply comes back with the old data.
    // Put the fact where the panel's own state keeps it (AUDIT: stage 4 owns
    // showing it in the interface).
    recordRestoreFailure(dbPath, err instanceof Error ? err.message : String(err));
  } else {
    console.error('[db] migrations failed:', err);
  }
  process.exit(1);
}

// Job worker: claims deploy jobs, sweeps expired leases on startup
const runtime = initWorker(db);

// Daily local snapshots of data.db (7 kept, rotated). Wired up here because it
// was not: the function existed but nothing called it, so the live host had an
// empty backups directory after weeks in production.
scheduleAutoBackup(sqlite);

// Schedule daily auto-backup to S3 (no-op until configured)
scheduleS3Backup(db, sqlite);

// Schedule daily fd-backup agent runs (per configured server) + deployment_logs
// retention cleanup. No-op for servers whose agent has never been provisioned.
scheduleBackups(db);

// Weekly `restic forget --prune` (stage 5, spec §7) — a different window than
// the nightly backup on purpose, see backup-scheduler.ts's schedulePrune doc.
schedulePrune(db);

// Stage 6, task 3 (docs/superpowers/plans/2026-08-15-backups-stage6-verification.md):
// daily restore-drill, weekly `restic check --read-data-subset=1/7`, and the
// hourly health-alert tick (deadman ping on success, webhook on alerts) — see
// backup-scheduler.ts's own doc above each for window/cadence reasoning.
scheduleDrill(db);
scheduleCheck(db);
scheduleHealthChecks(db);

// §4.3: разовый догоняющий засев числовой личности репозиториев. Нужен
// ровно один раз на установку — проектам, заведённым до колонки
// `github_repo_id`, и особенно тем, чей репозиторий УЖЕ переехал: по имени
// такой проект не найти ни в списке установки, ни в пуше, и автодеплой у
// него молчит. Дальше личность запоминается бесплатно, на горячем пути
// выдачи кредов.
scheduleRepoIdentityBackfill(db);

// ROADMAP §8.0: разовая сверка адреса вебхука GitHub App с доменом панели.
// Лечит установки, где домен панели сменили раньше, чем панель научилась
// тащить вебхук за собой (203.31.40.195: восемь проваленных доставок за три
// дня, в журнале панели — ни строки). Дальше сверку делает сама смена домена.
scheduleGithubAppWebhookSync(db);

// Task П5 (ROADMAP §3.5): daily Caddy access-log aggregation into
// traffic_stats, per owner server/project. No-op for a fresh install with no
// access-log data yet.
scheduleTraffic(db);

// ROADMAP §3.49: периодический пинг парка. До него `servers.status` писала
// только кнопка «Проверить», поэтому упавший клиентский сервер проявлялся
// упавшими деплоями задним числом, а тайл «Серверы» показывал возраст снимка
// вместо состояния. Частота и защита от шторма SSH — в доке планировщика.
scheduleServerHealth(db);

// Планировщика превью здесь НЕТ намеренно (решение владельца 21.09.2026):
// съёмка запускается ТОЛЬКО хуком после успешного деплоя — он висит в
// `deploy-pipeline.ts`, — и кнопкой «Обновить превью» в карточке проекта.
// Фоновый обход, живший тут с 2026-09-04, снят: правки контента через
// CMS-портал и так приезжают обычным деплоем, а значит час за часом
// запускать браузер с чужим JavaScript было не за что. Разбор — в шапке
// `services/screenshot-scheduler.ts` и ROADMAP §3.65.

// Спека 2026-09-07 (самообновление панели): раз в сутки — проверка
// releases/latest; при включённом тумблере — старт fd-selfupdate.service в
// ночном окне и только при пустой очереди. Разбор кадансов — в шапке файла.
scheduleSelfUpdate(db);

// Global middleware
app.use('*', loggerMiddleware);

/**
 * Хэши inline-скриптов собранного SPA — иначе собственный CSP панели их
 * запрещает (DOM-F4). Считается один раз на старте из ТОГО ЖЕ файла, который
 * уедет клиенту; разбор — packages/shared/src/security/inline-script-csp.ts.
 */
const INLINE_SCRIPT_HASHES = inlineScriptHashes('./ui/dist/index.html');

// Security headers
app.use(
  '*',
  secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", ...INLINE_SCRIPT_HASHES],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
    },
    crossOriginOpenerPolicy: 'same-origin',
    crossOriginResourcePolicy: 'same-origin',
  }),
);

// CORS — credentialed, so it must be OPT-IN, never the fallback.
//
// This used to be `NODE_ENV !== 'production'`, which fails OPEN: an install
// whose .env predates the NODE_ENV line, a hand-rolled `node server.js`, or a
// container that drops the var, all served production traffic while accepting
// credentialed cross-origin requests from http://localhost:5173. Any process
// able to bind that port on the operator's machine could then drive the whole
// authenticated API with the admin's cookie (AUDIT MED).
if (process.env.FD_DEV_CORS === '1') {
  console.warn(
    '⚠️  FD_DEV_CORS=1 — credentialed CORS enabled for http://localhost:5173. Never set this in production.',
  );
  app.use(
    '/api/*',
    cors({
      origin: 'http://localhost:5173',
      credentials: true,
    }),
  );
}

// Inject db into context
app.use('*', async (c, next) => {
  c.set('db', db);
  c.set('sqlite', sqlite);
  await next();
});

// IP whitelist — before auth, so a blocked IP can't even try to log in
// (no-op until the owner configures a list)
app.use('/api/*', ipWhitelistMiddleware);

// Public JSON endpoints must reject oversized streamed/chunked bodies before
// zValidator buffers and parses them. Request-count limits do not bound bytes:
// a handful of concurrent bodies was enough to exhaust the panel heap before
// PoW, credentials, or the setup loopback gate ran.
const PUBLIC_JSON_BODY_LIMIT = 64 * 1024;
const publicJsonTooLarge = (c: Context<Env>) =>
  c.json(
    { success: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'Слишком большой запрос' } },
    413,
  );
const publicJsonBodyLimit = bodyLimit({
  maxSize: PUBLIC_JSON_BODY_LIMIT,
  onError: publicJsonTooLarge,
});
const boundedPublicJson = async (c: Context<Env>, next: () => Promise<void>) => {
  try {
    return await publicJsonBodyLimit(c, next);
  } catch (err) {
    if (err instanceof Error && err.name === 'BodyLimitError') return publicJsonTooLarge(c);
    throw err;
  }
};
app.use('/api/auth/login', boundedPublicJson, createRateLimit(5, 60_000));
app.use('/api/settings/setup', boundedPublicJson);

// Rate limiting
// Only the login endpoint is brute-forceable; don't throttle /check (polled by
// the UI) or /logout. Un-spoofable IP key lives in the middleware (AUDIT T0.4).
// Post-auth password oracles. Both re-verify admin_password_hash, so with a
// stolen session cookie (XSS, shared machine) an attacker could grind the
// PASSWORD itself at the generic ceiling — useful for lateral reuse and for
// surviving session revocation. The backup-restore one is worse: the re-auth
// gate meant as a step-up control becomes the guessing surface (AUDIT Zone A
// LOW). Failures also feed the persistent per-account lockout. Provisioning
// (POST /api/backups/servers/:id/provision) re-verifies the same hash for the
// same reason (it hands S3 credentials to a target server) and belongs in the
// same bucket, not the generic ceiling.
app.use('/api/settings/password', createRateLimit(5, 60_000));
app.use('/api/settings/totp/disable', createRateLimit(5, 60_000));
app.use('/api/backups/restore', createRateLimit(5, 60_000));
app.use('/api/backups/config', onlyForMethod('PUT', createRateLimit(5, 60_000)));
app.use('/api/backups/servers/:id/provision', createRateLimit(5, 60_000));
app.use('/api/backups/servers/:id/restore', createRateLimit(5, 60_000));
// F6: POST /config/reveal re-verifies the caller's own password and, on
// success, hands back the two secrets that decrypt everything else at rest
// (ENCRYPTION_KEY and the backup passphrase) — the same step-up oracle as its
// siblings above, and the one with the highest payoff for a guess. It was
// missing from this enumeration and therefore fell through to the generic
// 600/min ceiling below; it belongs in the narrow bucket like the rest.
app.use('/api/backups/config/reveal', createRateLimit(5, 60_000));
// Task П6, review I3. DELETE /api/projects/:id/database re-verifies the
// caller's password before dropping a database — the same password oracle as
// its four neighbours above, and it belongs in the same narrow bucket rather
// than at the generic ceiling. Method-scoped on purpose: the GET on this exact
// path is what the project page reads to draw the card, and throttling THAT to
// five a minute would break the page to protect the DELETE.
app.use('/api/projects/:id/database', onlyForMethod('DELETE', createRateLimit(5, 60_000)));
// §3.17: ротация пароля базы re-verifies the caller's password too — the same
// oracle, and it gets the same narrow bucket. Its own path, so no method
// wrapper is needed: nothing else lives on it.
app.use('/api/projects/:id/database/password', createRateLimit(5, 60_000));
// §3.18: восстановление базы из снимка — оракул пароля И самая дорогая
// операция подсистемы сразу (restic по бакету + распаковка + pg_restore).
// Dry-run пароля не спрашивает, но `restic ls` по большому репозиторию стоит
// минут, поэтому свой бакет есть и у него.
app.use('/api/projects/:id/database/restore', createRateLimit(5, 60_000));
app.use('/api/projects/:id/database/restore/dry-run', createRateLimit(5, 60_000));
// The dump is not an oracle — it is a cost. Each call opens an SSH session and
// runs pg_dump with a 600-second ceiling; a handful of impatient clicks on
// «Скачать дамп» is enough to put a small VPS under load. Since §3.20 the
// archive is STREAMED rather than buffered in the panel's heap, so the cost is
// CPU and I/O on the target rather than the panel's memory — still a cost, and
// still this bucket. Its own path, so no wrapper needed.
app.use('/api/projects/:id/database/dump', createRateLimit(5, 60_000));
// Git-push auto-deploy webhook (task П1): public, per-project HMAC/token
// auth instead of a session — throttled tighter than the generic ceiling so
// a leaked/guessed project id can't be used to hammer the deploy queue.
app.use('/api/webhooks/deploy/*', createRateLimit(30, 60_000));
// GitHub App webhook (task П3): same throttle as the per-project route above
// — one fixed URL for every installation, so it's the single highest-volume
// public endpoint if the owner has several App-tracked repos pushing at once.
app.use('/api/webhooks/github-app', createRateLimit(30, 60_000));
/**
 * Общий потолок — против АНОНИМНОГО перебора, а не против собственной панели.
 *
 * ─── Почему он был неверен (UI-F2) ──────────────────────────────────────────
 *
 * Стояло `createRateLimit(100, 60_000)` без единой строки объяснения — в
 * отличие от всех узких вёдер выше, у каждого из которых расписано, какой
 * оракул или какую цену оно закрывает. И число это ни с чем не сверялось: сама
 * панель опрашивает свой же API, и её штатный расход попадал в тот же счётчик.
 * 2026-09-06 они столкнулись — панель с восемью проектами тратила 106 запросов
 * в минуту и отвечала `429` САМА СЕБЕ (UI-F1). Опрос с тех пор стал
 * константным (18/мин), но совпадение было не случайностью, а следствием: у
 * лимита не было запаса, потому что никто не считал, сколько нужно панели.
 *
 * ─── Что он на самом деле защищает ──────────────────────────────────────────
 *
 * Только неаутентифицированный трафик. Всё, что опасно ИМЕННО с сессией —
 * оракулы пароля, дорогие операции, вебхуки, — уже разобрано по узким вёдрам
 * выше; их комментарии прямо говорят «не на общем 100/мин». Для владельца с
 * действующей сессией это ведро не добавляет защиты вовсе: он и так может
 * всё, что панель умеет.
 *
 * Поэтому потолок поднят до значения, которого не достигает НИКАКОЙ разумный
 * клиент панели, но которое по-прежнему отсекает сканирование:
 *
 *   штатный опрос панели   18/мин  (список 5 с + метрики 10 с, см.
 *                                   ui/src/hooks/use-deploy-status.ts)
 *   десяток вкладок разом  ~180/мин
 *   потолок                600/мин
 *
 * Запас держится тестом `ui/src/hooks/__tests__/polling-budget.test.ts`:
 * расход панели обязан оставаться малой долей этого числа. Уронишь потолок
 * или разгонишь опрос — тест скажет раньше, чем панель начнёт отвечать 429
 * себе самой.
 */
app.use('/api/*', createRateLimit(600, 60_000));

// CSRF protection (production only — skips in dev)
app.use('/api/*', csrfProtection);

// Auth middleware for /api/* (except public paths)
app.use('/api/*', authMiddleware);

// Error handler
app.onError(errorHandler);

// Health check (no auth — useful for monitoring)
app.get('/health', (c) => c.json({ status: 'ok' }));

// API routes
app.route('/api', createApi(runtime));

// Static file serving (production only) — SPA fallback
if (process.env.NODE_ENV === 'production') {
  // Заголовки свежести. Ставятся ПОСЛЕ `next()`, потому что до него ответа
  // ещё нет, и ПЕРЕД `serveStatic` в порядке регистрации, потому что тот
  // ответ завершает. Политика общая с порталом — `@fd/shared/http`.
  app.use('/*', async (c, next) => {
    await next();
    if (!c.res.ok) return;
    const value = spaCacheControl(c.req.path, c.res.headers.get('content-type'));
    if (value) c.res.headers.set('Cache-Control', value);
  });
  app.use('/*', serveStatic({ root: './ui/dist' }));
  app.get('*', serveStatic({ root: './ui/dist', path: 'index.html' }));
}

// Start server
//
// Bind to loopback by default. Previously this called `serve({fetch, port})`
// with no hostname, so @hono/node-server bound 0.0.0.0 — and install.sh then
// ran `ufw allow 9000/tcp`, which put the deploy control plane on the open
// internet in cleartext. Verified externally on 2026-07-30: the panel answered
// on http://<public-ip>:9000. Caddy already reverse-proxies the panel over
// TLS, so the public bind was pure surplus risk — it also let an attacker
// supply their own X-Forwarded-For and thereby bypass the login rate limiter
// (AUDIT C-2).
//
// Set FD_HOST=0.0.0.0 only if you deliberately run without a reverse proxy.
const port = Number(process.env.PORT) || 9000;
const hostname = process.env.FD_HOST ?? '127.0.0.1';
if (hostname !== '127.0.0.1' && hostname !== 'localhost') {
  console.warn(
    `⚠️  FD_HOST=${hostname} — the panel is bound to a non-loopback address. Ensure a reverse proxy terminates TLS and that the port is NOT open in the firewall.`,
  );
}
console.log(`🚀 ${BRAND_NAME} server running on http://${hostname}:${port}`);

async function refreshLocalProxyAuthentication(): Promise<void> {
  if (!panelProxySecret() || !panelDomainSite(db)) return;
  const local = db.select().from(servers).where(eq(servers.isLocal, true)).get();
  if (!local) return;
  try {
    // Must finish before listen(): on the first upgraded boot this writes the
    // authenticated header into Caddy and only then persists the ready marker.
    await applyServerCaddyConfig(db, local.id, makePrivateKeyResolver(db));
  } catch (err) {
    const mode = proxyAuthEnforced()
      ? 'strict mode remains enabled from the persisted ready marker'
      : 'compatibility mode remains active to avoid locking out an upgraded install';
    console.error(`[proxy-auth] could not refresh the local Caddy route; ${mode}:`, err);
  }
}

void refreshLocalProxyAuthentication().finally(() => {
  serve({ fetch: app.fetch, port, hostname });
});

export default app;
export type AppType = typeof app;
