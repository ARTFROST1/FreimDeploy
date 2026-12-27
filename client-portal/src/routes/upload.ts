import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { DbClient } from '../db/client.js';
import { getClientById } from '../services/client-service.js';
import {
  bytesMatchExtension,
  isAllowedUploadFilename,
  saveUpload,
  UploadQuotaError,
} from '../services/upload-service.js';

type Env = { Variables: { db: DbClient; clientId: string } };

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
// Body-limit cap sits above the 5 MB file limit to leave headroom for
// multipart boilerplate (headers, boundary strings) around the file part —
// the exact 5 MB rule is still enforced afterwards against `file.size`/the
// decoded bytes. This cap exists purely so an oversized/adversarial request
// body never gets fully buffered into memory before that check runs.
const MAX_REQUEST_BYTES = 6 * 1024 * 1024;
// `image/svg+xml` is gone together with the `svg` extension — see the EXT_RE
// comment in services/upload-service.ts.
const ALLOWED_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/** POST /api/content/upload — session-authenticated image upload for the CMS
 * portal's image fields (roadmap 2.10). Mounted at `/api/content/upload`
 * ahead of `createContentRouter`'s `/:collection` in index.ts, and exposes
 * only POST /, so it can never be shadowed by (or shadow) the content
 * router's GET/PUT `/:collection` routes. */
export function createUploadRouter() {
  const app = new Hono<Env>();

  app.post(
    '/',
    bodyLimit({
      maxSize: MAX_REQUEST_BYTES,
      onError: (c) =>
        c.json({ success: false, error: { code: 'BAD_FILE', message: 'Файл больше 5 МБ' } }, 413),
    }),
    async (c) => {
      const db = c.get('db');
      const client = getClientById(db, c.get('clientId'));
      if (!client) {
        return c.json(
          { success: false, error: { code: 'UNAUTHORIZED', message: 'Неизвестный клиент' } },
          401,
        );
      }

      let formData: FormData;
      try {
        formData = await c.req.formData();
      } catch (err) {
        // `bodyLimit` above wraps the request body in a size-checked stream;
        // when the 6 MB cap trips it errors that stream with a
        // `BodyLimitError` rather than rejecting synchronously (no
        // Content-Length header on a FormData/Blob request body means the
        // middleware can't short-circuit before we start reading) — surface
        // that specific case as 413, everything else stays a generic 400.
        if (err instanceof Error && err.name === 'BodyLimitError') {
          return c.json(
            { success: false, error: { code: 'BAD_FILE', message: 'Файл больше 5 МБ' } },
            413,
          );
        }
        return c.json(
          { success: false, error: { code: 'BAD_FILE', message: 'Некорректный запрос' } },
          400,
        );
      }

      const file = formData.get('file');
      if (!(file instanceof File)) {
        return c.json(
          { success: false, error: { code: 'BAD_FILE', message: 'Файл не найден' } },
          400,
        );
      }

      // Filename extension gates the path/extension the file will be committed
      // under; the MIME type is checked too whenever the client did send one.
      // NEITHER is trusted as proof of what the file IS — that is the
      // magic-byte check further down, after the size limits.
      const nameOk = isAllowedUploadFilename(file.name);
      const typeOk = file.type === '' || ALLOWED_MIME_TYPES.has(file.type);
      if (!nameOk || !typeOk) {
        return c.json(
          { success: false, error: { code: 'BAD_FILE', message: 'Недопустимый тип файла' } },
          400,
        );
      }

      if (file.size > MAX_UPLOAD_BYTES) {
        return c.json(
          { success: false, error: { code: 'BAD_FILE', message: 'Файл больше 5 МБ' } },
          400,
        );
      }

      const bytes = Buffer.from(await file.arrayBuffer());
      if (bytes.length > MAX_UPLOAD_BYTES) {
        return c.json(
          { success: false, error: { code: 'BAD_FILE', message: 'Файл больше 5 МБ' } },
          400,
        );
      }

      // The actual bytes must BE an image of the format the extension claims.
      // Deliberately after both size checks, so an oversized file still reports
      // "больше 5 МБ" rather than a confusing "not an image". This is the only
      // check the client cannot influence by lying — the filename and the
      // Content-Type are both theirs to choose.
      if (!bytesMatchExtension(file.name, bytes)) {
        return c.json(
          {
            success: false,
            error: {
              code: 'BAD_FILE',
              message: 'Файл не похож на картинку — загрузите PNG, JPEG или WebP',
            },
          },
          400,
        );
      }

      // Separated from the validation checks above: anything thrown here is
      // an infrastructure failure (disk full, EACCES on UPLOADS_DIR, etc),
      // not a bad request from the client — surfacing it as 400 BAD_FILE
      // would mislead the user into re-picking a "bad" file that was fine.
      try {
        const tempPath = saveUpload(client.id, file.name, bytes);
        return c.json({ success: true, data: { tempPath } }, 201);
      } catch (err) {
        if (err instanceof UploadQuotaError) {
          return c.json(
            {
              success: false,
              error: {
                code: 'UPLOAD_QUOTA_EXCEEDED',
                message: 'Хранилище загрузок заполнено — опубликуйте или удалите старые черновики',
              },
            },
            507,
          );
        }
        console.error('saveUpload failed:', err);
        return c.json(
          {
            success: false,
            error: {
              code: 'UPLOAD_FAILED',
              message: 'Не удалось сохранить файл — попробуйте позже',
            },
          },
          500,
        );
      }
    },
  );

  return app;
}
