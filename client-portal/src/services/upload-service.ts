import { randomUUID } from 'node:crypto';
import { extname, join } from 'node:path';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statfsSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';

const DEFAULT_CLIENT_UPLOAD_BYTES = 100 * 1024 * 1024;
const DEFAULT_CLIENT_UPLOAD_FILES = 100;
const DEFAULT_GLOBAL_UPLOAD_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MIN_FREE_BYTES = 512 * 1024 * 1024;

export class UploadQuotaError extends Error {
  constructor(public readonly quota: 'client' | 'global' | 'free-space') {
    super(`Upload ${quota} quota exceeded`);
    this.name = 'UploadQuotaError';
  }
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function quotaLimits() {
  return {
    clientBytes: positiveIntegerEnv('PORTAL_UPLOAD_CLIENT_BYTES', DEFAULT_CLIENT_UPLOAD_BYTES),
    clientFiles: positiveIntegerEnv('PORTAL_UPLOAD_CLIENT_FILES', DEFAULT_CLIENT_UPLOAD_FILES),
    globalBytes: positiveIntegerEnv('PORTAL_UPLOAD_GLOBAL_BYTES', DEFAULT_GLOBAL_UPLOAD_BYTES),
    minFreeBytes: positiveIntegerEnv('PORTAL_UPLOAD_MIN_FREE_BYTES', DEFAULT_MIN_FREE_BYTES),
  };
}

// Image whitelist for NEW uploads. `EXT_RE` is the single source of truth for
// that list — routes/upload.ts derives its own filename check from it rather
// than repeating it.
//
// NO SVG. An SVG is a script-bearing document, not a picture: it can carry
// <script>, event handlers and external references, and these files are
// committed straight into the client's repository and then served from the
// client's own production domain (audit: «произвольный контент на домене
// клиента»). Nothing in the CMS needs client-supplied vector art, and unlike
// the raster formats an SVG cannot be validated by magic bytes at all — so it
// is simply not an accepted upload type any more.
const EXT_RE = /^(?:png|jpe?g|webp)$/i;
// Exactly `<uuid>.<ext>` — the only shape saveUpload ever produces. Anything
// else (path separators, `..`, extra dots) is rejected before it ever
// reaches the filesystem, since `name` here can come from a decoded
// fd-upload:// value that ultimately traces back to client-controlled draft
// JSON (Task 16 walks drafts for fd-upload:// strings).
//
// `svg` is STILL accepted here, unlike in `EXT_RE`: this regex guards reads and
// deletes of files that already exist on disk. A draft saved before svg was
// dropped still references `<uuid>.svg`, and refusing to read it would turn
// "publish my saved draft" into a permanent ImageMissingError with no way for
// the client to recover. New svg files can no longer be created.
const UPLOAD_NAME_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpe?g|webp|svg)$/i;

// A function rather than a module-level constant: reading
// `process.env.PORTAL_UPLOADS_DIR` lazily on every call (instead of once at
// import time) is what lets tests point uploads at a scratch tmpdir per-case
// via `process.env.PORTAL_UPLOADS_DIR = ...` in `beforeEach`.
export function uploadsDir(): string {
  return process.env['PORTAL_UPLOADS_DIR'] || '/var/lib/frostdeploy-portal/uploads';
}

function extensionOf(filename: string): string {
  return extname(filename).slice(1).toLowerCase();
}

/** Whitelist check the route runs on the uploaded filename before ever
 * calling `saveUpload` — exported so routes/upload.ts shares the exact same
 * `png|jpe?g|webp` list instead of maintaining its own copy. */
export function isAllowedUploadFilename(filename: string): boolean {
  return EXT_RE.test(extensionOf(filename));
}

/**
 * The real format of `bytes`, from its signature — or null if it is not one of
 * the three formats the portal accepts.
 *
 * WHY. Until now an upload was validated by its FILENAME plus an OPTIONAL
 * `Content-Type` the client could simply omit (`file.type === ''` was treated
 * as acceptable, because some browsers send nothing for .svg). So any bytes at
 * all could be committed to the client's repository under a `.png` name. Two
 * consequences the audit called out: an unreadable "png" breaks `astro:assets`
 * at build time and therefore breaks every future deploy of that site, and
 * arbitrary content ends up served from the client's own domain.
 *
 * Signatures only — no re-encode. A `sharp` dependency would be the stronger
 * answer (it also strips EXIF and normalises malformed-but-parseable files),
 * but it is a native module in a bundle that deliberately keeps
 * better-sqlite3 as its only one; the signature check closes the "arbitrary
 * bytes" hole, which is the security-relevant half.
 */
export function sniffImageFormat(bytes: Buffer): 'png' | 'jpeg' | 'webp' | null {
  // PNG: \x89PNG\r\n\x1a\n
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'png';
  }
  // JPEG: SOI marker FF D8, then the start of any APPn/other marker (FF).
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg';
  }
  // WebP: RIFF container whose form type is WEBP.
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

/**
 * True when `bytes` really are an image of the format `filename`'s extension
 * claims. Requiring the two to AGREE (not merely "the bytes are some image")
 * matters because the extension is what decides the committed path and the
 * `Content-Type` the site will later serve the file with.
 */
export function bytesMatchExtension(filename: string, bytes: Buffer): boolean {
  const ext = extensionOf(filename);
  const claimed = ext === 'jpg' ? 'jpeg' : ext;
  const actual = sniffImageFormat(bytes);
  return actual !== null && actual === claimed;
}

function storedUploadUsage(root: string, onlyClient?: string): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  let clientIds: string[];
  try {
    clientIds = onlyClient ? [onlyClient] : readdirSync(root);
  } catch {
    return { bytes, files };
  }

  for (const clientId of clientIds) {
    const dir = join(root, clientId);
    let names: string[];
    try {
      if (!lstatSync(dir).isDirectory()) continue;
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const stat = lstatSync(join(dir, name));
        if (!stat.isSymbolicLink() && stat.isFile()) {
          bytes += stat.size;
          files += 1;
        }
      } catch {
        // A concurrent publish may remove a file between readdir and lstat.
      }
    }
  }
  return { bytes, files };
}

/** Saves `bytes` under `${uploadsDir()}/<clientId>/<uuid>.<ext>` and returns
 * the draft-value placeholder `fd-upload://<uuid>.<ext>`. `filename` is only
 * used to derive (and validate) the extension — the actual bytes are
 * trusted as already-validated by the route. */
export function saveUpload(clientId: string, filename: string, bytes: Buffer): string {
  const ext = extensionOf(filename);
  if (!EXT_RE.test(ext)) {
    throw new Error('Недопустимый тип файла');
  }

  const root = uploadsDir();
  const dir = join(root, clientId);
  mkdirSync(root, { recursive: true });

  // Node handles requests on one event loop and everything in this block is
  // synchronous, so accounting plus the exclusive write is one atomic portal
  // operation: two concurrent requests cannot both observe the same capacity.
  const limits = quotaLimits();
  const clientUsage = storedUploadUsage(root, clientId);
  if (
    clientUsage.files + 1 > limits.clientFiles ||
    clientUsage.bytes + bytes.length > limits.clientBytes
  ) {
    throw new UploadQuotaError('client');
  }
  const globalUsage = storedUploadUsage(root);
  if (globalUsage.bytes + bytes.length > limits.globalBytes) {
    throw new UploadQuotaError('global');
  }
  const fs = statfsSync(root);
  if (Number(fs.bavail) * Number(fs.bsize) - bytes.length < limits.minFreeBytes) {
    throw new UploadQuotaError('free-space');
  }

  const name = `${randomUUID()}.${ext.toLowerCase()}`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), bytes, { flag: 'wx' });

  return `fd-upload://${name}`;
}

/** Reads back a previously-saved upload. `name` must be the bare
 * `<uuid>.<ext>` (no `fd-upload://` prefix, no path separators) — anything
 * else is rejected without touching the filesystem, so a crafted
 * `../../etc/passwd`-style name can never escape the client's upload dir. */
export function readUpload(clientId: string, name: string): Buffer | null {
  if (!UPLOAD_NAME_RE.test(name)) return null;

  try {
    return readFileSync(join(uploadsDir(), clientId, name));
  } catch {
    return null;
  }
}

/** Deletes a previously-saved upload once it's been committed to the repo
 * (Task 16 publish flow). Same name validation as `readUpload` — a name that
 * doesn't match `<uuid>.<ext>` is silently ignored rather than touching the
 * filesystem, since `deleteUpload` is only ever meant to run on names that
 * already round-tripped through a successful `readUpload`. Missing-file and
 * permission errors are left to the caller (publish's best-effort cleanup
 * logs and moves on; it must never fail an already-committed publish). */
export function deleteUpload(clientId: string, name: string): void {
  if (!UPLOAD_NAME_RE.test(name)) return;
  unlinkSync(join(uploadsDir(), clientId, name));
}

/** Simple GC sweep run once on portal boot: deletes any upload file older
 * than `maxAgeDays` across all clients. Uploads are meant to be short-lived
 * (committed to the repo on publish, or abandoned); this is the backstop for
 * abandoned drafts. Never throws — a broken UPLOADS_DIR must not prevent the
 * portal from starting. */
export function sweepUploads(maxAgeDays = 7): void {
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;

  const root = uploadsDir();
  let clientDirs: string[];
  try {
    clientDirs = readdirSync(root);
  } catch {
    return; // uploads dir doesn't exist yet — nothing to sweep
  }

  for (const clientId of clientDirs) {
    const dir = join(root, clientId);
    let entries: string[];
    try {
      // lstatSync (not statSync): a client "directory" that is actually a
      // symlink must not be followed — treat it like any other non-directory
      // entry and skip it.
      const dirStat = lstatSync(dir);
      if (!dirStat.isDirectory()) continue;
      entries = readdirSync(dir);
    } catch {
      continue;
    }

    for (const entry of entries) {
      const filePath = join(dir, entry);
      try {
        // lstatSync so a symlink planted inside an upload dir is inspected
        // as itself, never followed to whatever (possibly outside
        // UPLOADS_DIR) it points at.
        const stat = lstatSync(filePath);
        if (stat.isSymbolicLink()) continue;
        if (stat.isFile() && stat.mtimeMs < cutoff) {
          unlinkSync(filePath);
        }
      } catch {
        // A single file's stat/unlink failing (permissions, race with a
        // concurrent publish) must not abort the rest of the sweep.
      }
    }
  }
}
