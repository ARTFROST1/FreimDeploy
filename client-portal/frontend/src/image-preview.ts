/**
 * One file already picked/uploaded for an image field this session, keyed by
 * the `fd-upload://…` tempPath its upload returned. Lives in Editor (a
 * `useRef`, so it survives re-renders without itself triggering one) and is
 * threaded down through the same recursion as `fieldErrors`/`missPaths` —
 * every image FieldInput needs it to resolve its own preview and, in
 * Editor's onFormEdit, to read the file for the live iframe patch (a
 * `fd-upload://` URL means nothing to the iframe's own origin). `url` is an
 * `URL.createObjectURL(file)` blob URL made once per selected file and
 * revoked when a replacement pushes it out (see `handleFileSelect` in
 * SchemaForm) — never regenerated on every render, which would leak one
 * blob URL per render.
 */
export interface UploadCacheEntry {
  file: File;
  url: string;
}
export type UploadCache = Map<string, UploadCacheEntry>;

/** Preview URL for an image living in the client repo's `src/assets`. A
 *  field's value is a registry key, not a URL: the real address
 *  (`/_astro/…`) is only known to the site build, so the portal itself
 *  serves the bytes (see Task 3's `/api/content/asset` endpoint). */
export function assetPreviewUrl(key: string): string {
  return `/api/content/asset?key=${encodeURIComponent(key)}`;
}

/** CMS-F20. Превью картинки из `public/` клиентского сайта — через ТОТ ЖЕ
 *  прокси, а не по адресу сайта.
 *
 *  Раньше здесь строился `${siteUrl}${value}`, и адрес был верным: сайт
 *  действительно отдаёт файл по нему. Загрузить его браузер всё равно не
 *  давал — CSP портала (`img-src 'self' data: blob:`) не пускает чужой
 *  источник, и это правильно: портал рисует контент, написанный клиентами,
 *  а прежний широкий `https:` из политики убрали осознанно. Проще увести
 *  картинку на свой домен, чем открывать чужие. */
export function publicPreviewUrl(sitePath: string): string {
  const key = sitePath.replace(/^\/+/, '');
  return `/api/content/asset?key=${encodeURIComponent(key)}&root=public`;
}

/**
 * Turn an image field's value into something an `<img src>` can load. Four
 * branches:
 *
 *   'fd-upload://<uuid>.<ext>' — a file just picked, not yet published: its
 *        preview is the blob URL from the session cache (gone after a page
 *        reload — the cache is in-memory only, so a stale draft's thumbnail
 *        is blank until the client re-picks — see Editor's onFormEdit doc
 *        for the matching limitation on the live iframe side).
 *   '/images/...'               — a site-absolute path (a public image on
 *        the site, a legacy value predating the move to `src/assets`):
 *        served from `public/` through the portal's own proxy (CMS-F20).
 *        Was `${siteUrl}${value}` — a correct address the portal's own CSP
 *        would not let the browser load.
 *   'https://...'               — an already-absolute external URL: used
 *        as-is.
 *   'cms/<uuid>.<ext>'          — a `src/assets` registry key: the site
 *        serves nothing at that path, so the bytes come from the client
 *        repo via `/api/content/asset` instead.
 */
/* CMS-F20: параметр `siteUrl` убран НАМЕРЕННО. Пока он был в сигнатуре,
 * он приглашал снова собрать адрес картинки по домену сайта — ровно то, что
 * CSP портала и запрещает. Теперь все четыре ветки ведут либо на свой домен,
 * либо на уже абсолютный внешний URL. */
export function resolvePreview(value: unknown, cache?: UploadCache): string {
  if (typeof value !== 'string' || !value) return '';
  if (value.startsWith('fd-upload://')) return cache?.get(value)?.url ?? '';
  if (value.startsWith('/')) return publicPreviewUrl(value);
  if (value.includes('://')) return value;
  return assetPreviewUrl(value);
}
