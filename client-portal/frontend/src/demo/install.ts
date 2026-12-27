/**
 * Витринный (demo) режим CMS-портала — подмена `window.fetch` ДО рендера
 * (см. вызов из main.tsx), включается только `VITE_DEMO=1`. Отдаёт конверты
 * ровно того вида, что настоящий API (`api.ts`'s `request()`:
 * `{success, data}` / `{success:false, error:{code,message,fields,retryAfterSec}}`),
 * так что ни экраны, ни api.ts, ни роутер этот файл не трогает и не знает о
 * его существовании.
 *
 * Состояние — модульные переменные (сбрасываются перезагрузкой страницы,
 * что и требуется: демо всегда стартует с чистого правдоподобного набора
 * данных). Правки применяются к нему in-memory, поэтому «Сохранить» →
 * «Опубликовать» → возврат в список действительно показывают то, что только
 * что отредактировали — как локальный патч списка в CatalogLayout ожидает.
 *
 * Неизвестный `/api/...` путь → `{success:true, data:null}` + `console.warn`
 * (спека задачи) — экран должен пережить дыру в покрытии, а не упасть.
 */
import type {
  SchemaDoc,
  JsonSchemaDef,
  CollectionData,
  EntrySummary,
  EntryDetail,
  ValidationFieldError,
} from '../api';
import {
  demoMe,
  DEMO_EMAIL,
  demoSchema,
  demoHero,
  demoSections,
  demoFeatures,
  demoReviews,
  demoPricing,
  demoFaq,
  demoRating,
  demoShowcase,
  demoTeam,
  demoNavigation,
  demoFooter,
  demoAddress,
  demoPages,
  demoCategories,
  demoProjects,
  demoSitePages,
  DEMO_ENTRIES_CONTRACT,
} from './fixtures';

// ── in-memory состояние ─────────────────────────────────────────────────────

interface CollectionRecord {
  itemSchema: JsonSchemaDef;
  kind: 'array' | 'singleton';
  value: unknown;
  hasDraft: boolean;
}

interface EntryRecord {
  slug: string;
  frontmatter: Record<string, unknown>;
  body: string;
  sha: string;
}

const schemaDoc: SchemaDoc = demoSchema();

const collections: Record<string, CollectionRecord> = {
  hero: {
    itemSchema: schemaDoc.collections['hero']!.itemSchema,
    kind: 'singleton',
    value: demoHero(),
    hasDraft: false,
  },
  sections: {
    itemSchema: schemaDoc.collections['sections']!.itemSchema,
    kind: 'singleton',
    value: demoSections(),
    hasDraft: false,
  },
  features: {
    itemSchema: schemaDoc.collections['features']!.itemSchema,
    kind: 'array',
    value: demoFeatures(),
    hasDraft: false,
  },
  reviews: {
    itemSchema: schemaDoc.collections['reviews']!.itemSchema,
    kind: 'array',
    value: demoReviews(),
    hasDraft: false,
  },
  // Начинает с несохранённого черновика (hasDraft:true) — витрина сразу
  // показывает точку «есть неопубликованное» в сайдбаре Editor'а, не
  // дожидаясь, пока клиент сам что-то поправит.
  services: {
    itemSchema: schemaDoc.collections['services']!.itemSchema,
    kind: 'array',
    value: demoPricing(),
    hasDraft: true,
  },
  faq: {
    itemSchema: schemaDoc.collections['faq']!.itemSchema,
    kind: 'array',
    value: demoFaq(),
    hasDraft: true,
  },
  rating: {
    itemSchema: schemaDoc.collections['rating']!.itemSchema,
    kind: 'singleton',
    value: demoRating(),
    hasDraft: false,
  },
  showcase: {
    itemSchema: schemaDoc.collections['showcase']!.itemSchema,
    kind: 'array',
    value: demoShowcase(),
    hasDraft: false,
  },
  team: {
    itemSchema: schemaDoc.collections['team']!.itemSchema,
    kind: 'array',
    value: demoTeam(),
    hasDraft: false,
  },
  navigation: {
    itemSchema: schemaDoc.collections['navigation']!.itemSchema,
    kind: 'singleton',
    value: demoNavigation(),
    hasDraft: false,
  },
  footer: {
    itemSchema: schemaDoc.collections['footer']!.itemSchema,
    kind: 'singleton',
    value: demoFooter(),
    hasDraft: false,
  },
  address: {
    itemSchema: schemaDoc.collections['address']!.itemSchema,
    kind: 'singleton',
    value: demoAddress(),
    hasDraft: false,
  },
  pages: {
    itemSchema: schemaDoc.collections['pages']!.itemSchema,
    kind: 'singleton',
    value: demoPages(),
    hasDraft: false,
  },
  categories: {
    itemSchema: schemaDoc.collections['categories']!.itemSchema,
    kind: 'array',
    value: demoCategories(),
    hasDraft: false,
  },
};

const entries: EntryRecord[] = demoProjects().map((p, i) => ({
  slug: p.slug,
  frontmatter: p.frontmatter,
  body: p.body,
  sha: `demo-sha-${i}-0`,
}));

const auth = {
  authenticated: true,
  totpEnabled: false,
  totpPendingSecret: null as string | null,
  // Первый вызов login() в сессии демонстрирует экран смены пароля один раз
  // (спека: экран должен быть кликабелен), но checkAuth() на КАЖДОЙ
  // перезагрузке страницы отвечает false — холодный старт всегда сразу
  // пускает в редактор (спека: демо — про экраны, не про аутентификацию).
  firstLoginDone: false,
};

let uploadCounter = 0;

// ── утилиты ──────────────────────────────────────────────────────────────

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Envelope<T> {
  success: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
    fields?: ValidationFieldError[];
    retryAfterSec?: number;
  };
}

function ok<T>(data: T, status = 200): Response {
  const body: Envelope<T> = { success: true, data };
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function fail(
  status: number,
  code: string,
  message: string,
  extra?: { fields?: ValidationFieldError[]; retryAfterSec?: number },
): Response {
  const body: Envelope<never> = { success: false, error: { code, message, ...extra } };
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function readJsonBody(init: RequestInit | undefined): Record<string, unknown> {
  if (typeof init?.body !== 'string') return {};
  try {
    return JSON.parse(init.body) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Минимальная проверка `required` — не полноценный Ajv (сервер валидирует
 *  куда строже — типы, maxLength, pattern), но её достаточно, чтобы форма
 *  реально показала карточку с ошибками поля, если оставить обязательное
 *  поле пустым, а не притворяться, что валидации не существует. */
function checkRequired(
  schema: JsonSchemaDef,
  value: unknown,
  basePath: string,
): ValidationFieldError[] {
  const obj = (value ?? {}) as Record<string, unknown>;
  const errors: ValidationFieldError[] = [];
  for (const key of schema.required ?? []) {
    const v = obj[key];
    if (v === undefined || v === null || v === '') {
      errors.push({ path: `${basePath}/${key}`, message: 'Обязательное поле' });
    }
  }
  return errors;
}

function validateCollectionValue(rec: CollectionRecord, value: unknown): ValidationFieldError[] {
  if (rec.kind === 'singleton') return checkRequired(rec.itemSchema, value, '');
  const items = Array.isArray(value) ? value : [];
  const errors: ValidationFieldError[] = [];
  items.forEach((item, idx) => errors.push(...checkRequired(rec.itemSchema, item, `/${idx}`)));
  return errors;
}

function slugify(title: string): string {
  const map: Record<string, string> = {
    а: 'a',
    б: 'b',
    в: 'v',
    г: 'g',
    д: 'd',
    е: 'e',
    ё: 'e',
    ж: 'zh',
    з: 'z',
    и: 'i',
    й: 'y',
    к: 'k',
    л: 'l',
    м: 'm',
    н: 'n',
    о: 'o',
    п: 'p',
    р: 'r',
    с: 's',
    т: 't',
    у: 'u',
    ф: 'f',
    х: 'h',
    ц: 'ts',
    ч: 'ch',
    ш: 'sh',
    щ: 'sch',
    ъ: '',
    ы: 'y',
    ь: '',
    э: 'e',
    ю: 'yu',
    я: 'ya',
  };
  const translit = title
    .toLowerCase()
    .split('')
    .map((ch) => map[ch] ?? ch)
    .join('');
  const base =
    translit
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'item';
  let slug = base;
  let n = 2;
  while (entries.some((e) => e.slug === slug)) {
    slug = `${base}-${n}`;
    n += 1;
  }
  return slug;
}

function entrySummary(e: EntryRecord): EntrySummary {
  return {
    slug: e.slug,
    frontmatter: e.frontmatter,
    hasBody: e.body.trim().length > 0,
    sha: e.sha,
  };
}

function entryDetail(e: EntryRecord): EntryDetail {
  return { ...entrySummary(e), body: e.body };
}

function nextSha(slug: string): string {
  return `demo-sha-${slug}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

// ── роутинг ──────────────────────────────────────────────────────────────

/** `/api/entries/:collection[/:slug]` — единственная entries-коллекция демо
 *  ('projects'), но матчер написан по имени из URL, а не захардкожен, на
 *  случай если фикстуры когда-нибудь заведут вторую. */
const ENTRIES_RE = /^\/api\/entries\/([^/]+)(?:\/([^/]+))?$/;
const CONTENT_ONE_RE = /^\/api\/content\/([^/]+)$/;
const CONTENT_PUBLISH_RE = /^\/api\/content\/([^/]+)\/publish$/;

async function route(
  pathname: string,
  method: string,
  init: RequestInit | undefined,
): Promise<Response> {
  // ── auth ───────────────────────────────────────────────────────────────
  if (pathname === '/api/auth/challenge' && method === 'GET') {
    return ok({
      challenge: `demo-${Math.random().toString(36).slice(2)}`,
      // Достаточно высокая, чтобы полоса прогресса реально мелькнула на
      // экране (пара chunk'ов solvePow), но не настолько, чтобы демо
      // тормозило — не про капчу, а про то, что экран логина существует.
      difficulty: 16,
      expiresAt: Date.now() + 120_000,
      sig: 'demo-sig',
    });
  }

  if (pathname === '/api/auth/login' && method === 'POST') {
    await delay(300);
    const body = readJsonBody(init);
    if (auth.totpEnabled && !body['totpCode']) {
      return fail(401, 'TOTP_REQUIRED', 'Нужен код из приложения-аутентификатора');
    }
    auth.authenticated = true;
    const forcePasswordChange = !auth.firstLoginDone;
    auth.firstLoginDone = true;
    return ok({ authenticated: true, mustChangePassword: forcePasswordChange });
  }

  if (pathname === '/api/auth/check' && method === 'GET') {
    // Холодный старт/перезагрузка — всегда сразу внутрь (см. шапку файла).
    return ok({
      authenticated: auth.authenticated,
      mustChangePassword: false,
      totpEnabled: auth.totpEnabled,
    });
  }

  if (pathname === '/api/auth/password' && method === 'POST') {
    await delay(400);
    return ok({ changed: true, revokedSessions: 0 });
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    auth.authenticated = false;
    return ok({ loggedOut: true });
  }

  if (pathname === '/api/auth/totp/setup' && method === 'POST') {
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    auth.totpPendingSecret = secret;
    const otpauthUri = `otpauth://totp/Freim%20Deploy%20Demo:${encodeURIComponent(
      DEMO_EMAIL,
    )}?secret=${secret}&issuer=Freim%20Deploy%20Demo`;
    return ok({ secret, otpauthUri });
  }

  if (pathname === '/api/auth/totp/enable' && method === 'POST') {
    // Демо не хранит настоящих TOTP-секретов — любой 6-значный код (форма
    // сама блокирует кнопку до 6 символов) считается верным.
    auth.totpEnabled = true;
    auth.totpPendingSecret = null;
    return ok({ totpEnabled: true });
  }

  if (pathname === '/api/auth/totp/disable' && method === 'POST') {
    auth.totpEnabled = false;
    return ok({ totpEnabled: false });
  }

  // ── me ─────────────────────────────────────────────────────────────────
  if (pathname === '/api/me' && method === 'GET') return ok(demoMe());
  if (pathname === '/api/me/pages' && method === 'GET') return ok(demoSitePages());
  if (pathname === '/api/me/schema' && method === 'GET') return ok(schemaDoc);

  // ── content (singleton/array collections) ────────────────────────────
  if (pathname === '/api/content' && method === 'GET') {
    const all: Record<string, CollectionData> = {};
    for (const [name, rec] of Object.entries(collections)) {
      all[name] = {
        kind: rec.kind,
        schema: rec.itemSchema,
        value: rec.value,
        hasDraft: rec.hasDraft,
      };
    }
    return ok(all);
  }

  if (pathname === '/api/content/upload' && method === 'POST') {
    await delay(250);
    const form = init?.body instanceof FormData ? init.body : null;
    const file = form?.get('file');
    const name = file instanceof File ? file.name : 'upload.png';
    const ext = name.includes('.') ? name.split('.').pop() : 'png';
    uploadCounter += 1;
    return ok({ tempPath: `fd-upload://demo-${uploadCounter}-${Date.now().toString(36)}.${ext}` });
  }

  let m = pathname.match(CONTENT_PUBLISH_RE);
  if (m && method === 'POST') {
    const name = decodeURIComponent(m[1]!);
    const rec = collections[name];
    if (!rec) return fail(404, 'NOT_FOUND', `Коллекция «${name}» не найдена`);
    await delay(400);
    rec.hasDraft = false;
    return ok({ value: rec.value, redeploy: { id: 'demo-redeploy', status: 'queued' } });
  }

  m = pathname.match(CONTENT_ONE_RE);
  if (m) {
    const name = decodeURIComponent(m[1]!);
    const rec = collections[name];
    if (!rec) return fail(404, 'NOT_FOUND', `Коллекция «${name}» не найдена`);
    if (method === 'GET') {
      return ok<CollectionData>({
        kind: rec.kind,
        schema: rec.itemSchema,
        value: rec.value,
        hasDraft: rec.hasDraft,
      });
    }
    if (method === 'PUT') {
      const body = readJsonBody(init);
      const value = body['value'];
      const fields = validateCollectionValue(rec, value);
      if (fields.length > 0) {
        return fail(400, 'VALIDATION', 'Проверьте отмеченные поля', { fields });
      }
      await delay(400);
      rec.value = value;
      rec.hasDraft = true;
      return ok({ saved: true });
    }
  }

  // ── entries (projects) ───────────────────────────────────────────────
  m = pathname.match(ENTRIES_RE);
  if (m) {
    const collectionName = decodeURIComponent(m[1]!);
    const slug = m[2] !== undefined ? decodeURIComponent(m[2]) : null;
    if (collectionName !== 'projects') {
      return fail(404, 'NOT_FOUND', `Коллекция записей «${collectionName}» не найдена`);
    }

    if (slug === null && method === 'GET') {
      const sorted = [...entries].sort((a, b) => a.slug.localeCompare(b.slug));
      return ok({ entries: sorted.map(entrySummary), contract: DEMO_ENTRIES_CONTRACT });
    }

    if (slug === null && method === 'PUT') {
      // CREATE — slug генерируется сервером из title (как в entries-service.ts).
      const body = readJsonBody(init);
      const frontmatter = (body['frontmatter'] ?? {}) as Record<string, unknown>;
      const fields = checkRequired(schemaDoc.entries!['projects']!.itemSchema, frontmatter, '');
      if (fields.length > 0)
        return fail(400, 'VALIDATION', 'Проверьте отмеченные поля', { fields });
      await delay(400);
      const title =
        typeof frontmatter['title'] === 'string' && frontmatter['title']
          ? frontmatter['title']
          : 'novy-proekt';
      const newSlug = slugify(title);
      entries.push({
        slug: newSlug,
        frontmatter,
        body: typeof body['body'] === 'string' ? body['body'] : '',
        sha: nextSha(newSlug),
      });
      const draft = frontmatter['draft'] === true;
      return ok(
        draft
          ? { slug: newSlug }
          : { slug: newSlug, redeploy: { id: 'demo-redeploy', status: 'queued' } },
      );
    }

    const idx = slug !== null ? entries.findIndex((e) => e.slug === slug) : -1;

    if (slug !== null && method === 'GET') {
      if (idx === -1) return fail(404, 'NOT_FOUND', 'Запись не найдена');
      return ok(entryDetail(entries[idx]!));
    }

    if (slug !== null && method === 'PUT') {
      if (idx === -1) return fail(404, 'NOT_FOUND', 'Запись не найдена');
      const body = readJsonBody(init);
      const sha = body['sha'];
      if (typeof sha !== 'string' || sha.length === 0) {
        return fail(400, 'SHA_REQUIRED', 'Не передан sha записи');
      }
      if (sha !== entries[idx]!.sha) {
        return fail(409, 'CONFLICT', 'Запись изменилась в другом месте — обновите её');
      }
      const frontmatter = (body['frontmatter'] ?? {}) as Record<string, unknown>;
      const fields = checkRequired(schemaDoc.entries!['projects']!.itemSchema, frontmatter, '');
      if (fields.length > 0)
        return fail(400, 'VALIDATION', 'Проверьте отмеченные поля', { fields });
      await delay(400);
      entries[idx] = {
        slug,
        frontmatter,
        body: typeof body['body'] === 'string' ? body['body'] : entries[idx]!.body,
        sha: nextSha(slug),
      };
      return ok({ slug, redeploy: { id: 'demo-redeploy', status: 'queued' } });
    }

    if (slug !== null && method === 'DELETE') {
      if (idx === -1) return fail(404, 'NOT_FOUND', 'Запись не найдена');
      await delay(400);
      entries.splice(idx, 1);
      return ok({ deleted: true, redeploy: { id: 'demo-redeploy', status: 'queued' } });
    }
  }

  if (pathname === '/api/deploy-status' && method === 'GET') {
    return ok({ status: 'success' });
  }

  console.warn(`[fd-demo] нет обработчика для ${method} ${pathname} — отвечаю success:null`);
  return ok(null);
}

function requestUrl(input: RequestInfo | URL): { pathname: string } {
  const raw =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const url = new URL(raw, window.location.origin);
  return { pathname: url.pathname };
}

/** Подмена `window.fetch` — вызывается ОДИН раз, до первого рендера
 *  (main.tsx). Не-`/api/...` запросы (шрифты, картинки — те что реально идут
 *  через fetch, а не через `<img src>`) уходят в настоящий `fetch`
 *  без изменений. */
export function installDemoMode(): void {
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const { pathname } = requestUrl(input);
    if (!pathname.startsWith('/api/')) return realFetch(input, init);
    const method = (init?.method ?? 'GET').toUpperCase();
    try {
      return await route(pathname, method, init);
    } catch (err) {
      console.error('[fd-demo] обработчик упал', pathname, err);
      return fail(500, 'DEMO_ERROR', err instanceof Error ? err.message : String(err));
    }
  };
  console.info(
    '%c[fd-demo] витринный режим включён — все данные локальные, сеть не используется.',
    'color:#2563eb;font-weight:600',
  );
}
