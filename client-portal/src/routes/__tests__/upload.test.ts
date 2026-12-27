import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  lstatSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as schema from '../../db/schema.js';
import type { DbClient } from '../../db/client.js';
import { encrypt } from '../../lib/crypto.js';
import { createSession } from '../../services/session-service.js';
import { sessionCookieName } from '../../lib/session-cookie.js';
import { createSessionAuthMiddleware } from '../../middleware/session-auth.js';
import { createUploadRouter } from '../upload.js';
import {
  bytesMatchExtension,
  isAllowedUploadFilename,
  readUpload,
  saveUpload,
  sniffImageFormat,
  sweepUploads,
} from '../../services/upload-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../db/migrations');
const ENCRYPTION_KEY = 'k'.repeat(32);

function makeDb() {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });

  db.insert(schema.portalClients)
    .values({
      id: 'client1',
      email: 'client@example.com',
      passwordHash: 'unused-here',
      frostdeployBaseUrl: 'http://localhost:9000',
      frostdeployProjectId: 'proj1',
      frostdeployApiKeyEncrypted: encrypt('fdkey', ENCRYPTION_KEY),
      githubPatEncrypted: encrypt('ghp_pat', ENCRYPTION_KEY),
      repoOwner: 'acme',
      repoName: 'demo',
      branch: 'main',
      siteUrl: 'https://demo.example.com',
    })
    .run();

  return db;
}

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient; clientId: string } }>();
  app.use('/*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('/*', createSessionAuthMiddleware());
  app.route('/', createUploadRouter());
  return app;
}

/** A REAL session row for `clientId`, plus the cookie header that presents it.
 *  Sessions are stateful now (portal_sessions), so a test cannot mint a
 *  self-contained token any more — which is exactly the property the change
 *  bought: a token with no row behind it authenticates nothing. */
function sessionCookie(db: DbClient, clientId: string): string {
  const { token } = createSession(db, clientId);
  return `${sessionCookieName()}=${token}`;
}

// A minimal valid 1x1 PNG.
const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc0c00000030101007e2b2b8f0000000049454e44ae426082',
  'hex',
);

describe('upload router', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;
  let uploadsDir: string;

  beforeEach(() => {
    uploadsDir = mkdtempSync(join(tmpdir(), 'fd-uploads-'));
    process.env['PORTAL_UPLOADS_DIR'] = uploadsDir;
    db = makeDb();
    app = makeApp(db);
  });

  afterEach(() => {
    delete process.env['PORTAL_UPLOADS_DIR'];
    delete process.env['PORTAL_UPLOAD_CLIENT_BYTES'];
    delete process.env['PORTAL_UPLOAD_CLIENT_FILES'];
    delete process.env['PORTAL_UPLOAD_GLOBAL_BYTES'];
    delete process.env['PORTAL_UPLOAD_MIN_FREE_BYTES'];
    rmSync(uploadsDir, { recursive: true, force: true });
  });

  it('POST / returns 401 when unauthenticated', async () => {
    const form = new FormData();
    form.set('file', new Blob([PNG_1X1], { type: 'image/png' }), 'hero.png');

    const res = await app.request('/', { method: 'POST', body: form });
    expect(res.status).toBe(401);
  });

  it('POST / with a valid png returns 201 with an fd-upload:// tempPath', async () => {
    const form = new FormData();
    form.set('file', new Blob([PNG_1X1], { type: 'image/png' }), 'hero.png');

    const res = await app.request('/', {
      method: 'POST',
      headers: { cookie: sessionCookie(db, 'client1') },
      body: form,
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { success: boolean; data: { tempPath: string } };
    expect(body.success).toBe(true);
    expect(body.data.tempPath).toMatch(
      /^fd-upload:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/,
    );

    // The file actually landed under UPLOADS_DIR/<clientId>/<uuid>.png.
    const name = body.data.tempPath.replace('fd-upload://', '');
    const clientDir = join(uploadsDir, 'client1');
    expect(readdirSync(clientDir)).toContain(name);
  });

  it('POST / rejects a disallowed extension (.exe) with 400 BAD_FILE', async () => {
    const form = new FormData();
    form.set(
      'file',
      new Blob([Buffer.from('MZ...')], { type: 'application/octet-stream' }),
      'virus.exe',
    );

    const res = await app.request('/', {
      method: 'POST',
      headers: { cookie: sessionCookie(db, 'client1') },
      body: form,
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      success: boolean;
      error: { code: string; message: string };
    };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('BAD_FILE');
    expect(body.error.message).toBe('Недопустимый тип файла');
  });

  it('POST / rejects a file over 5 MB with 400 BAD_FILE', async () => {
    const big = Buffer.alloc(5 * 1024 * 1024 + 1, 1);
    const form = new FormData();
    form.set('file', new Blob([big], { type: 'image/png' }), 'huge.png');

    const res = await app.request('/', {
      method: 'POST',
      headers: { cookie: sessionCookie(db, 'client1') },
      body: form,
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      success: boolean;
      error: { code: string; message: string };
    };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('BAD_FILE');
    expect(body.error.message).toBe('Файл больше 5 МБ');
  });

  it('POST / with no file field returns 400 BAD_FILE', async () => {
    const form = new FormData();
    form.set('notfile', 'oops');

    const res = await app.request('/', {
      method: 'POST',
      headers: { cookie: sessionCookie(db, 'client1') },
      body: form,
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { success: boolean; error: { code: string } };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('BAD_FILE');
  });

  it('POST / rejects a request body over the 6 MB body-limit cap with 413 BAD_FILE', async () => {
    const huge = Buffer.alloc(7 * 1024 * 1024, 1);
    const form = new FormData();
    form.set('file', new Blob([huge], { type: 'image/png' }), 'huge.png');

    const res = await app.request('/', {
      method: 'POST',
      headers: { cookie: sessionCookie(db, 'client1') },
      body: form,
    });

    expect(res.status).toBe(413);
    const body = (await res.json()) as {
      success: boolean;
      error: { code: string; message: string };
    };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('BAD_FILE');
    expect(body.error.message).toBe('Файл больше 5 МБ');
  });

  it('POST / returns 500 UPLOAD_FAILED (not 400) when saveUpload fails for an infra reason', async () => {
    // A real filesystem error rather than a mock: vi.spyOn can't stub
    // node:fs exports (the ESM module namespace isn't configurable), so
    // instead point PORTAL_UPLOADS_DIR at a path where a segment is a plain
    // file — mkdirSync(..., { recursive: true }) inside saveUpload then
    // throws a genuine ENOTDIR, exercising the same catch block a disk-full
    // or EACCES error would hit in production.
    const brokenParent = mkdtempSync(join(tmpdir(), 'fd-uploads-broken-'));
    const notADir = join(brokenParent, 'not-a-dir');
    writeFileSync(notADir, 'x');
    process.env['PORTAL_UPLOADS_DIR'] = notADir;

    try {
      const form = new FormData();
      form.set('file', new Blob([PNG_1X1], { type: 'image/png' }), 'hero.png');

      const res = await app.request('/', {
        method: 'POST',
        headers: { cookie: sessionCookie(db, 'client1') },
        body: form,
      });

      expect(res.status).toBe(500);
      const body = (await res.json()) as {
        success: boolean;
        error: { code: string; message: string };
      };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('UPLOAD_FAILED');
      expect(body.error.message).toBe('Не удалось сохранить файл — попробуйте позже');
    } finally {
      rmSync(brokenParent, { recursive: true, force: true });
    }
  });

  it('POST / returns 507 and writes nothing when the client quota is exhausted', async () => {
    process.env['PORTAL_UPLOAD_CLIENT_BYTES'] = String(PNG_1X1.length);
    process.env['PORTAL_UPLOAD_MIN_FREE_BYTES'] = '1';
    const post = async () => {
      const form = new FormData();
      form.set('file', new Blob([PNG_1X1], { type: 'image/png' }), 'hero.png');
      return app.request('/', {
        method: 'POST',
        headers: { cookie: sessionCookie(db, 'client1') },
        body: form,
      });
    };

    expect((await post()).status).toBe(201);
    const rejected = await post();
    expect(rejected.status).toBe(507);
    const body = (await rejected.json()) as { error: { code: string } };
    expect(body.error.code).toBe('UPLOAD_QUOTA_EXCEEDED');
    expect(readdirSync(join(uploadsDir, 'client1'))).toHaveLength(1);
  });

  // AUDIT: uploads were validated by FILENAME plus an OPTIONAL Content-Type the
  // client could simply omit, so any bytes at all could be committed to the
  // client's repository under a `.png` name — an unreadable "png" breaks
  // astro:assets and therefore every future deploy of that site, and arbitrary
  // content ends up served from the client's own domain.
  describe('magic-byte validation', () => {
    const post = (bytes: Uint8Array, filename: string, type: string) => {
      const form = new FormData();
      // `new Uint8Array(bytes)` rather than the Buffer itself: a Buffer's
      // backing store is typed `ArrayBufferLike`, which BlobPart does not accept.
      form.set('file', new Blob([new Uint8Array(bytes)], { type }), filename);
      return app.request('/', {
        method: 'POST',
        headers: { cookie: sessionCookie(db, 'client1') },
        body: form,
      });
    };

    it('rejects non-image bytes wearing a .png name and an image/png Content-Type', async () => {
      const res = await post(Buffer.from('<?php system($_GET[0]); ?>'), 'hero.png', 'image/png');
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe('BAD_FILE');
      expect(body.error.message).toBe('Файл не похож на картинку — загрузите PNG, JPEG или WebP');
      // Nothing was written.
      expect(readdirSync(uploadsDir)).not.toContain('client1');
    });

    it('rejects an SVG — it is a script-bearing document, not a picture', async () => {
      const svg = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      );
      // Both spellings the old code accepted: the .svg extension…
      expect((await post(svg, 'logo.svg', 'image/svg+xml')).status).toBe(400);
      // …and an SVG smuggled in under a raster name.
      expect((await post(svg, 'logo.png', 'image/png')).status).toBe(400);
    });

    it('rejects real image bytes whose format disagrees with the extension', async () => {
      // A genuine PNG offered as .jpg: the extension decides the committed path
      // and the Content-Type the site will serve it with, so the two must agree.
      const res = await post(PNG_1X1, 'hero.jpg', 'image/jpeg');
      expect(res.status).toBe(400);
    });

    it('accepts a genuine JPEG and a genuine WebP', async () => {
      const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
      expect((await post(jpeg, 'hero.jpg', 'image/jpeg')).status).toBe(201);

      const webp = Buffer.concat([
        Buffer.from('RIFF', 'ascii'),
        Buffer.from([0x24, 0, 0, 0]),
        Buffer.from('WEBP', 'ascii'),
        Buffer.alloc(32),
      ]);
      expect((await post(webp, 'hero.webp', 'image/webp')).status).toBe(201);
    });

    it('still reports an oversized file as "больше 5 МБ", not as "not an image"', async () => {
      // Order matters for the message the client sees: the size checks run first,
      // so a 6 MB buffer of zeros is not misdiagnosed as a bad file type.
      const big = Buffer.alloc(5 * 1024 * 1024 + 1, 1);
      const res = await post(big, 'huge.png', 'image/png');
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { message: string } };
      expect(body.error.message).toBe('Файл больше 5 МБ');
    });
  });
});

describe('upload-service', () => {
  let uploadsDir: string;

  beforeEach(() => {
    uploadsDir = mkdtempSync(join(tmpdir(), 'fd-uploads-svc-'));
    process.env['PORTAL_UPLOADS_DIR'] = uploadsDir;
  });

  afterEach(() => {
    delete process.env['PORTAL_UPLOADS_DIR'];
    delete process.env['PORTAL_UPLOAD_CLIENT_BYTES'];
    delete process.env['PORTAL_UPLOAD_CLIENT_FILES'];
    delete process.env['PORTAL_UPLOAD_GLOBAL_BYTES'];
    delete process.env['PORTAL_UPLOAD_MIN_FREE_BYTES'];
    rmSync(uploadsDir, { recursive: true, force: true });
  });

  it('sniffImageFormat identifies the three accepted formats and nothing else', () => {
    expect(sniffImageFormat(PNG_1X1)).toBe('png');
    expect(sniffImageFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    expect(
      sniffImageFormat(
        Buffer.concat([
          Buffer.from('RIFF', 'ascii'),
          Buffer.from([1, 2, 3, 4]),
          Buffer.from('WEBP', 'ascii'),
        ]),
      ),
    ).toBe('webp');

    expect(sniffImageFormat(Buffer.from('<svg></svg>'))).toBeNull();
    expect(sniffImageFormat(Buffer.from('GIF89a'))).toBeNull();
    expect(sniffImageFormat(Buffer.from([]))).toBeNull();
    // Truncated PNG signature — a prefix must not count as a match.
    expect(sniffImageFormat(Buffer.from([0x89, 0x50, 0x4e]))).toBeNull();
    // RIFF container that is not WebP (e.g. a WAV).
    expect(
      sniffImageFormat(
        Buffer.concat([
          Buffer.from('RIFF', 'ascii'),
          Buffer.from([1, 2, 3, 4]),
          Buffer.from('WAVE', 'ascii'),
        ]),
      ),
    ).toBeNull();
  });

  it('bytesMatchExtension treats .jpg and .jpeg as the same format', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    expect(bytesMatchExtension('a.jpg', jpeg)).toBe(true);
    expect(bytesMatchExtension('a.jpeg', jpeg)).toBe(true);
    expect(bytesMatchExtension('a.JPG', jpeg)).toBe(true);
    expect(bytesMatchExtension('a.png', jpeg)).toBe(false);
  });

  it('saveUpload refuses to create a new .svg, but readUpload still serves an existing one', () => {
    // Dropping svg from the upload allowlist must not brick a draft saved before
    // the change: publishing it has to be able to read the file back.
    expect(isAllowedUploadFilename('logo.svg')).toBe(false);
    expect(() => saveUpload('client1', 'logo.svg', Buffer.from('<svg/>'))).toThrow();

    const name = '11111111-1111-1111-1111-111111111111.svg';
    mkdirSync(join(uploadsDir, 'client1'), { recursive: true });
    writeFileSync(join(uploadsDir, 'client1', name), '<svg/>');
    expect(readUpload('client1', name)).toEqual(Buffer.from('<svg/>'));
  });

  it('saveUpload writes the file and readUpload reads it back', () => {
    const tempPath = saveUpload('client1', 'photo.jpg', Buffer.from('bytes'));
    expect(tempPath).toMatch(/^fd-upload:\/\//);
    const name = tempPath.replace('fd-upload://', '');

    const read = readUpload('client1', name);
    expect(read).toEqual(Buffer.from('bytes'));
  });

  it('enforces client file quota before creating another file', () => {
    process.env['PORTAL_UPLOAD_MIN_FREE_BYTES'] = '1';
    process.env['PORTAL_UPLOAD_CLIENT_FILES'] = '1';
    saveUpload('client1', 'photo.jpg', Buffer.from('bytes'));
    expect(() => saveUpload('client1', 'second.jpg', Buffer.from('x'))).toThrow(
      'Upload client quota exceeded',
    );
    expect(readdirSync(join(uploadsDir, 'client1'))).toHaveLength(1);
  });

  it('enforces the shared byte quota across clients', () => {
    process.env['PORTAL_UPLOAD_MIN_FREE_BYTES'] = '1';
    process.env['PORTAL_UPLOAD_GLOBAL_BYTES'] = '5';
    saveUpload('client1', 'photo.jpg', Buffer.from('1234'));
    expect(() => saveUpload('client2', 'photo.jpg', Buffer.from('12'))).toThrow(
      'Upload global quota exceeded',
    );
    expect(readdirSync(uploadsDir)).not.toContain('client2');
  });

  it('preserves the configured free-space watermark', () => {
    process.env['PORTAL_UPLOAD_MIN_FREE_BYTES'] = String(Number.MAX_SAFE_INTEGER);
    expect(() => saveUpload('client1', 'photo.jpg', Buffer.from('bytes'))).toThrow(
      'Upload free-space quota exceeded',
    );
    // Quota rejection happens before a per-client directory is created.
    expect(existsSync(join(uploadsDir, 'client1'))).toBe(false);
  });

  it('readUpload rejects path-traversal names without touching the filesystem', () => {
    saveUpload('client1', 'photo.jpg', Buffer.from('bytes'));

    expect(readUpload('client1', '../client2/secret.jpg')).toBeNull();
    expect(readUpload('client1', '../../etc/passwd')).toBeNull();
    expect(readUpload('client1', 'not-a-uuid.jpg')).toBeNull();
    expect(readUpload('client1', 'nonexistent-file-that-does-not-exist.jpg')).toBeNull();
  });

  it('readUpload returns null for a well-formed name that does not exist', () => {
    expect(readUpload('client1', '11111111-1111-1111-1111-111111111111.png')).toBeNull();
  });

  it('sweepUploads(7) deletes files older than 7 days but keeps fresh ones', () => {
    const oldPath = saveUpload('client1', 'old.png', Buffer.from('old'));
    const freshPath = saveUpload('client1', 'fresh.png', Buffer.from('fresh'));

    const oldName = oldPath.replace('fd-upload://', '');
    const freshName = freshPath.replace('fd-upload://', '');

    const oldFile = join(uploadsDir, 'client1', oldName);
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(oldFile, eightDaysAgo, eightDaysAgo);

    sweepUploads(7);

    const remaining = readdirSync(join(uploadsDir, 'client1'));
    expect(remaining).not.toContain(oldName);
    expect(remaining).toContain(freshName);
  });

  it('sweepUploads does not throw when UPLOADS_DIR does not exist', () => {
    rmSync(uploadsDir, { recursive: true, force: true });
    expect(() => sweepUploads(7)).not.toThrow();
  });

  it('sweepUploads ignores stray non-directory entries under UPLOADS_DIR', () => {
    writeFileSync(join(uploadsDir, 'stray-file.txt'), 'not a client dir');
    expect(() => sweepUploads(7)).not.toThrow();
  });

  it('sweepUploads skips symlinks instead of following/deleting through them', () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'fd-uploads-outside-'));
    const outsideFile = join(outsideDir, 'secret.png');
    writeFileSync(outsideFile, 'do-not-touch');
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(outsideFile, eightDaysAgo, eightDaysAgo);

    try {
      const clientDir = join(uploadsDir, 'client1');
      mkdirSync(clientDir, { recursive: true });
      const linkPath = join(clientDir, 'link-to-outside.png');
      symlinkSync(outsideFile, linkPath);

      sweepUploads(7);

      // The symlink entry itself must still be there (not unlinked as a
      // stale "file") — lstat, not stat, so we inspect the link itself
      // rather than following it.
      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
      // And the sweep must never have followed it to touch/delete the
      // out-of-uploads-dir target it points at.
      expect(readFileSync(outsideFile, 'utf8')).toBe('do-not-touch');
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
