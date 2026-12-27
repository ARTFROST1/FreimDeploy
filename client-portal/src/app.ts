import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { serveStatic } from '@hono/node-server/serve-static';
import { inlineScriptHashes } from '@fd/shared/csp';
import { spaCacheControl } from '@fd/shared/http';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import type { DbClient } from './db/client.js';
import { createRateLimit, sessionBucketKeyFromToken } from './middleware/rate-limit.js';
import { readSessionToken } from './lib/session-cookie.js';
import { csrfProtection, devCorsEnabled } from './middleware/csrf.js';
import { createSessionAuthMiddleware } from './middleware/session-auth.js';
import { createPasswordGate } from './middleware/password-gate.js';
import { createAdminAuthMiddleware } from './middleware/admin-auth.js';
import { createAuthRouter } from './routes/auth.js';
import {
  createContentRouter,
  createDeployStatusRouter,
  createMeRouter,
  createAssetRouter,
} from './routes/content.js';
import { createEntriesRouter } from './routes/entries.js';
import { createUploadRouter } from './routes/upload.js';
import { createAdminRouter } from './routes/admin.js';

export type Env = {
  Variables: { db: DbClient; clientId: string; sessionId: string };
};

export interface AppOptions {
  db: DbClient;
  sessionSecret: string;
  encryptionKey: string;
  /** Omitted/empty → the loopback admin API is not mounted at all. */
  adminToken?: string | undefined;
  /** Serve the built SPA from ./public/dist. Defaults to production only. */
  serveSpa?: boolean;
}

/**
 * Minimum length for `PORTAL_SESSION_SECRET`. 32 chars is the shortest thing
 * worth calling a secret here; the placeholder check catches the far more
 * likely failure — the `change-me…` value from the deployment template being
 * carried into production (the same class of finding as the panel's unchecked
 * `ENCRYPTION_KEY`).
 */
export const MIN_SESSION_SECRET_LENGTH = 32;

/** Throws when the configured session secret is too weak to boot with. */
export function assertStrongSessionSecret(secret: string | undefined): string {
  if (!secret) throw new Error('PORTAL_SESSION_SECRET environment variable is not set');
  if (secret.length < MIN_SESSION_SECRET_LENGTH) {
    throw new Error(
      `PORTAL_SESSION_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters (got ${secret.length})`,
    );
  }
  if (/^change-me/i.test(secret)) {
    throw new Error('PORTAL_SESSION_SECRET is still the placeholder value — set a real secret');
  }
  return secret;
}

/**
 * Extra `img-src` sources.
 *
 * The wildcard `https:` used to sit here so the image-field thumbnail of a
 * LEGACY value (`/images/cms/foo.png`, resolved against the client's own site —
 * see frontend/src/image-preview.ts) would load. A blanket `https:` in the
 * policy of a page that renders client-authored content is exactly the hole CSP
 * exists to close, so it is gone; an operator whose fleet still has pre-
 * `src/assets` sites restores just those origins with
 * `PORTAL_IMG_SRC="https://*.example.com"`. Images that live in the repository
 * (everything uploaded since the src/assets move) are served same-origin
 * through `/api/content/asset` and need nothing here.
 */
function extraImgSrc(): string[] {
  const raw = process.env.PORTAL_IMG_SRC;
  if (!raw) return [];
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// spaCacheControl (CMS-F33) переехала в @fd/shared/http — панель ставится на
// чужие серверы и обновляет себя сама, ей нужна та же политика кэша, и копия
// вместо переноса разъехалась бы молча. Ре-экспорт сохраняет прежний путь
// импорта для тестов портала.
export { spaCacheControl };

/**
 * 1 MB cap on content request bodies. A draft is JSON text — the biggest real
 * one is a few dozen KB — while the route used to buffer whatever was sent,
 * which in a multi-tenant process means one client can exhaust memory for
 * everyone (audit: «Нет bodyLimit на /api/content/* → один клиент кладёт
 * процесс всех тенантов»).
 */
const CONTENT_BODY_LIMIT_BYTES = 1024 * 1024;
const AUTH_BODY_LIMIT_BYTES = 64 * 1024;

/** The upload endpoint has its own (larger) limit — see routes/upload.ts. */
const UPLOAD_PATH = '/api/content/upload';

/**
 * Builds the portal's Hono app. Separated from `serve()` (src/index.ts) so
 * tests can mount the real, fully-wired app — the auth deny-by-default test in
 * particular has to see the SAME middleware stack production does, which is
 * impossible if the only export also opens a database and binds a port.
 */
export function createApp(options: AppOptions): Hono<Env> {
  const { db, sessionSecret, encryptionKey, adminToken } = options;
  assertStrongSessionSecret(sessionSecret);
  const serveSpa = options.serveSpa ?? process.env.NODE_ENV === 'production';

  const app = new Hono<Env>();

  app.use(
    '*',
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        // Хэши inline-скриптов собранного SPA: без них собственный CSP портала
        // запрещает его же скрипт первой отрисовки (DOM-F4). Считается из того
        // самого файла, который уедет клиенту, — разъехаться им негде.
        scriptSrc: ["'self'", ...inlineScriptHashes('./public/dist/index.html')],
        styleSrc: ["'self'", "'unsafe-inline'"],
        // `blob:` for the object-URL thumbnail of a just-picked-but-unpublished
        // image (the picker's `URL.createObjectURL`); `data:` for inline icons.
        // See `extraImgSrc` for why the old `https:` wildcard is gone.
        imgSrc: ["'self'", 'data:', 'blob:', ...extraImgSrc()],
        connectSrc: ["'self'"],
        // The editor iframes the client's LIVE https site (the exact origin is
        // enforced in the React shell against /api/me siteUrl; CSP just needs
        // to not block the mechanism). http://localhost for local dev.
        frameSrc: ['https:', 'http://localhost:*', 'http://127.0.0.1:*'],
        // The portal must never be framed itself: it is the thing holding the
        // session, and clickjacking it means clickjacking commit access to a
        // production repository.
        frameAncestors: ["'none'"],
        // No <base href> injection — a single injected tag would otherwise
        // re-point every relative script/fetch URL on the page.
        baseUri: ["'none'"],
        // Forms can only post back to the portal, so an injected form cannot
        // exfiltrate a password to a third party.
        formAction: ["'self'"],
        objectSrc: ["'none'"],
      },
    }),
  );

  // Credentialed cross-origin access for the Vite dev server. Explicit opt-in
  // (`PORTAL_DEV_CORS=1`) rather than `NODE_ENV !== 'production'`, which failed
  // OPEN whenever the variable was missing — see `devCorsEnabled`.
  if (devCorsEnabled()) {
    app.use('/api/*', cors({ origin: 'http://localhost:5174', credentials: true }));
  }

  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });

  // CMS-F4 (2026-08-17): раньше здесь был ОДИН лимит 100/мин на IP для всего
  // /api/* — каталог (миниатюра на каждый товар) плюс поллинг деплоя
  // пробивали его легитимной сессией на ~60-90 товарах, а офис за NAT делил
  // один bucket на всех. Раскладка теперь такая:
  //
  //   /api/auth/login      5/мин на IP   — как было (плюс PoW и lockout);
  //   POST /api/auth/*    20/мин на IP   — password/totp/logout, отдельно от
  //                                        login, чтобы 429 общего трафика
  //                                        никогда не кормил fail2ban-джейл
  //                                        (его failregex смотрит POST /api/auth/*);
  //   /api/* без куки     60/мин на IP   — анонимный щит: до session-auth
  //                                        доходят только этих 60;
  //   /api/content/asset 600/мин на сессию — миниатюры, самый массовый трафик:
  //                                        каталог на 500 товаров грузится с
  //                                        одного захода;
  //   /api/* с кукой     300/мин на сессию — всё остальное: навигация, схема,
  //                                        сохранения, поллинг.
  //
  // Ключ сессионных лимитов — sha256 куки-токена (sessionBucketKeyFromToken),
  // НЕ IP: две вкладки и NAT-офис больше не делят bucket. Кука здесь ещё не
  // проверена на валидность — подделка куки уводит запрос с анонимного щита
  // на пер-токенный bucket, но дальше session-auth отвечает дешёвым 401, а
  // ротацию токенов ограничивает потолок MAX_BUCKETS в самом лимитере.
  const sessionKey = (c: Context) => sessionBucketKeyFromToken(readSessionToken(c));
  const hasSessionCookie = (c: Context) => readSessionToken(c) !== '';
  const ASSET_PATH = '/api/content/asset';

  // Always-on IP ceiling. A cookie is untrusted until session-auth verifies it:
  // treating any non-empty token as authenticated let an attacker rotate fake
  // cookies and mint unlimited per-token buckets/SQLite lookups.
  app.use('/api/*', createRateLimit(1200, 60_000));
  app.use('/api/auth/login', createRateLimit(5, 60_000));
  app.use(
    '/api/auth/*',
    createRateLimit(20, 60_000, {
      skip: (c) => c.req.method !== 'POST' || c.req.path === '/api/auth/login',
    }),
  );
  app.use('/api/*', createRateLimit(60, 60_000, { skip: (c) => hasSessionCookie(c) }));
  app.use(
    ASSET_PATH,
    createRateLimit(600, 60_000, { key: sessionKey, skip: (c) => !hasSessionCookie(c) }),
  );
  app.use(
    UPLOAD_PATH,
    createRateLimit(20, 60_000, { key: sessionKey, skip: (c) => !hasSessionCookie(c) }),
  );
  app.use(
    '/api/*',
    createRateLimit(300, 60_000, {
      key: sessionKey,
      skip: (c) => !hasSessionCookie(c) || c.req.path === ASSET_PATH || c.req.path === UPLOAD_PATH,
    }),
  );
  app.use('/api/*', csrfProtection);

  const authBodyLimit = bodyLimit({
    maxSize: AUTH_BODY_LIMIT_BYTES,
    onError: (c) =>
      c.json(
        { success: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'Слишком большой запрос' } },
        413,
      ),
  });
  app.use('/api/auth/*', async (c, next) => {
    try {
      return await authBodyLimit(c, next);
    } catch (err) {
      if (err instanceof Error && err.name === 'BodyLimitError') {
        return c.json(
          {
            success: false,
            error: { code: 'PAYLOAD_TOO_LARGE', message: 'Слишком большой запрос' },
          },
          413,
        );
      }
      throw err;
    }
  });

  // Deny-by-default: EVERY /api/* route needs a session except the handful of
  // exact paths listed in PUBLIC_API_PATHS (middleware/session-auth.ts). The
  // previous wiring enumerated the PROTECTED prefixes, so every route added
  // afterwards was public until someone remembered to extend that list.
  app.use('/api/*', createSessionAuthMiddleware());

  // Body cap for content routes, skipping the upload endpoint (its own limit is
  // 6 MB — a 1 MB cap there would break every image upload).
  const tooLarge = (c: Context<Env>) =>
    c.json(
      { success: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'Слишком большой запрос' } },
      413,
    );
  const contentBodyLimit = bodyLimit({
    maxSize: CONTENT_BODY_LIMIT_BYTES,
    onError: tooLarge,
  });
  // `/api/entries/*` shares the same body-size and password-gate protections
  // as `/api/content/*` — same repo-write trust level (a client still on the
  // owner-issued password must not be able to commit a catalog entry either,
  // and an entries PUT body deserves the same 1 MB cap a content draft gets).
  // Hono's `.use()` in this version only takes a single path pattern, not an
  // array — so each protected prefix gets its own registration rather than
  // one shared call.
  const contentAndEntriesLimit = async (c: Context<Env>, next: () => Promise<void>) => {
    if (c.req.path === UPLOAD_PATH) {
      await next();
      return;
    }
    try {
      return await contentBodyLimit(c, next);
    } catch (err) {
      // `onError` above only fires when the request declares an oversized
      // `Content-Length`. Without that header (a chunked or streamed body)
      // `bodyLimit` instead ERRORS THE STREAM, which surfaces here as the
      // handler's `c.req.json()` rejecting with a BodyLimitError — and an
      // uncaught one of those is a 500, i.e. the limit would "work" while
      // looking like a portal bug. Same shape as the upload route's own catch.
      if (err instanceof Error && err.name === 'BodyLimitError') return tooLarge(c);
      throw err;
    }
  };
  app.use('/api/content/*', contentAndEntriesLimit);
  app.use('/api/entries/*', contentAndEntriesLimit);

  // Authenticated but not yet allowed to edit: a client still on the password
  // the owner handed them must run POST /api/auth/password first.
  app.use('/api/content/*', createPasswordGate());
  app.use('/api/entries/*', createPasswordGate());

  app.route('/api/auth', createAuthRouter(sessionSecret, encryptionKey));
  // Mounted BEFORE createContentRouter and exposing only POST / — so it can
  // never be shadowed by (or shadow) that router's GET/PUT `/:collection`.
  app.route('/api/content/upload', createUploadRouter());
  // Same reasoning as /upload: mounted BEFORE createContentRouter and exposing
  // only GET / — otherwise that router's `/:collection` would swallow the
  // `asset` path.
  app.route('/api/content/asset', createAssetRouter(encryptionKey));
  app.route('/api/content', createContentRouter(encryptionKey));
  // Entries (Task 7/8): file-backed CRUD collections, a distinct namespace
  // from `/api/content`'s single-JSON-file collections — mounted alongside
  // it, under the same session-auth (`/api/*` above, deny-by-default) and the
  // same body-limit/password-gate wiring just above.
  app.route('/api/entries', createEntriesRouter(encryptionKey));
  app.route('/api/deploy-status', createDeployStatusRouter(encryptionKey));
  app.route('/api/me', createMeRouter(encryptionKey));

  // Loopback-only admin API for the panel to provision clients. Not mounted at
  // all unless PORTAL_ADMIN_TOKEN is set, so a portal deployed without it never
  // exposes /admin — no rate-limit/csrf needed here, they only match /api/*
  // above; the auth middleware enforces loopback + bearer token.
  if (adminToken) {
    app.use('/admin/*', createAdminAuthMiddleware(adminToken));
    app.route('/admin', createAdminRouter(encryptionKey));
  }

  app.get('/health', (c) => c.json({ status: 'ok' }));

  if (serveSpa) {
    app.use('/*', async (c, next) => {
      await next();
      if (!c.res.ok) return;
      const value = spaCacheControl(c.req.path, c.res.headers.get('content-type'));
      if (value) c.res.headers.set('Cache-Control', value);
    });
    app.use('/*', serveStatic({ root: './public/dist' }));
    app.get('*', serveStatic({ root: './public/dist', path: 'index.html' }));
  }

  return app;
}
