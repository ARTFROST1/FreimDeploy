/**
 * Server-side discovery of a client's site structure — the pages it has and
 * which editable field ([data-cms] key) renders on which page.
 *
 * Why server-side: the earlier approach had the in-iframe fd-edit script
 * report its nav links / field inventory over postMessage on load. That proved
 * unreliable in practice (timing against the portal wiring its listener, the
 * announce handshake, view-transition navigation), leaving the page picker
 * empty and cross-page field focus blind. The site is the client's own PUBLIC
 * site, so the portal can just fetch its sitemap and page HTML directly and
 * derive both deterministically — no dependence on the iframe messaging at all.
 *
 * A `data-cms` attribute's value IS the portal's field key
 * (`collection:itemId:field`, itemId empty for singletons), so collecting the
 * distinct `data-cms` values on a page gives exactly the keys the form panel
 * uses — no parsing/normalisation needed.
 */

export interface SitePages {
  /** Site-relative pathnames, sorted, always including '/'. */
  pages: string[];
  /** field key ("collection:itemId:field") → pathnames it appears on. */
  fieldPages: Record<string, string[]>;
}

const TTL_MS = 60_000;
const MAX_PAGES = 60;
const MAX_SUB_SITEMAPS = 8;
const MAX_LOCS_PER_SITEMAP = 120;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const FETCH_TIMEOUT_MS = 8000;
const CONCURRENCY = 6;

const cache = new Map<string, { at: number; data: SitePages }>();

/** Discover `{ pages, fieldPages }` for a site, cached briefly per origin. */
export async function fetchSitePages(
  siteUrl: string,
  now: number = Date.now(),
): Promise<SitePages> {
  const base = siteUrl.replace(/\/+$/, '');
  const cached = cache.get(base);
  if (cached && now - cached.at < TTL_MS) return cached.data;

  // The origin every request this call makes must stay inside. Derived from the
  // client's DB-stored siteUrl, never from anything in a response.
  let origin: string;
  try {
    origin = new URL(base).origin;
  } catch {
    return { pages: ['/'], fieldPages: {} };
  }
  if (!isFetchableOrigin(origin)) {
    console.warn('fetchSitePages refused a non-public siteUrl origin:', origin);
    return { pages: ['/'], fieldPages: {} };
  }

  const pages = await discoverPaths(base, origin);
  const fieldPages: Record<string, string[]> = {};
  await mapLimit(pages, CONCURRENCY, async (path) => {
    const keys = await scanPageKeys(`${base}${path}`, origin);
    for (const key of keys) (fieldPages[key] ??= []).push(path);
  });
  // Deterministic order (a field on several pages, e.g. header/footer, lists
  // them sorted) so callers can pick a stable "first page" to navigate to.
  for (const list of Object.values(fieldPages)) list.sort();

  const data: SitePages = { pages, fieldPages };
  cache.set(base, { at: now, data });
  return data;
}

/** For tests: drop the memoised result so a fresh fetch runs. */
export function clearSitePagesCache(): void {
  cache.clear();
}

/**
 * Site-relative pathnames from the sitemap. Sitemap `<loc>`s carry the
 * configured `site` host (often a placeholder like example.com), never the
 * deployed origin — so only their pathname is used. Tries the astro layout
 * (sitemap-index → sitemap-N) first, then a flat sitemap, and always includes
 * '/' so an absent/broken sitemap still yields a usable single-page list.
 */
async function discoverPaths(base: string, origin: string): Promise<string[]> {
  const indexLocs = await fetchLocs(`${base}/sitemap-index.xml`, origin);
  const subSitemaps = indexLocs.filter((u) => /\.xml(\?|$)/.test(u)).slice(0, MAX_SUB_SITEMAPS);

  let pageUrls: string[] = [];
  if (subSitemaps.length) {
    for (const sm of subSitemaps) {
      // Only the PATHNAME of a sub-sitemap <loc> is used, re-anchored to `base`
      // — a sitemap that lists `https://internal.corp/secrets.xml` can never
      // make this fetch anything but `${base}/secrets.xml`.
      const smPath = toPath(sm);
      if (smPath) pageUrls.push(...(await fetchLocs(`${base}${smPath}`, origin)));
    }
  } else if (indexLocs.length) {
    pageUrls = indexLocs; // a flat sitemap that happened to be named *-index
  }
  // Once an index named sub-sitemaps, do not add fallback requests after they
  // returned empty: that would exceed the fan-out budget (and usually refetch
  // sitemap-0, which the index already named).
  if (!pageUrls.length && !subSitemaps.length) {
    pageUrls = await fetchLocs(`${base}/sitemap-0.xml`, origin);
  }
  if (!pageUrls.length && !subSitemaps.length) {
    pageUrls = await fetchLocs(`${base}/sitemap.xml`, origin);
  }

  const paths = new Set<string>(['/']);
  for (const url of pageUrls) {
    const p = toPath(url);
    if (p) paths.add(p);
  }
  return [...paths].sort().slice(0, MAX_PAGES);
}

/** `<loc>` values from a sitemap XML document; [] on any fetch/parse failure. */
async function fetchLocs(url: string, origin: string): Promise<string[]> {
  const xml = await fetchText(url, origin);
  if (!xml) return [];
  const locs: string[] = [];
  const re = /<loc>\s*([^<\s]+)\s*<\/loc>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null && locs.length < MAX_LOCS_PER_SITEMAP) {
    locs.push(decodeXml(m[1]!));
  }
  return locs;
}

/** Distinct `data-cms` attribute values on a page; [] on failure. */
async function scanPageKeys(url: string, origin: string): Promise<string[]> {
  const html = await fetchText(url, origin);
  if (!html) return [];
  const keys = new Set<string>();
  const re = /data-cms="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) keys.add(decodeXml(m[1]!));
  return [...keys];
}

function toPath(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).pathname;
  } catch {
    // Already a path?
    return rawUrl.startsWith('/') ? rawUrl : null;
  }
}

function decodeXml(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/**
 * Hostnames that must never be fetched, expressed as literal-IP patterns.
 *
 * Only literals are checked, not DNS answers: this function is called with the
 * client's OWN provisioned siteUrl (a public https site), the resolution is the
 * OS's, and adding a resolve-then-compare step introduces a TOCTOU window
 * without removing the need for the origin pin below. What this catches is the
 * case that actually reaches here — a siteUrl that was provisioned as an
 * internal address, deliberately or by mistake.
 */
const PRIVATE_HOST_PATTERNS: RegExp[] = [
  /^localhost$/i,
  /^127\./, // 127/8
  /^10\./, // 10/8
  /^172\.(1[6-9]|2[0-9]|3[01])\./, // 172.16/12
  /^192\.168\./, // 192.168/16
  /^169\.254\./, // 169.254/16 link-local (cloud metadata)
  /^0\./, // 0.0.0.0/8
  /^\[?::1\]?$/, // IPv6 loopback
  /^\[?(f[cd][0-9a-f]{2}):/i, // fc00::/7 unique-local
  /^\[?fe80:/i, // IPv6 link-local
];

/**
 * Whether an origin is one this service may talk to at all: https, and not a
 * loopback/private/link-local address.
 *
 * `http://localhost` is allowed only under the same explicit dev flag the CORS
 * relaxation uses, so a developer can point a local portal at a local site
 * without that permission existing in production.
 */
export function isFetchableOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }

  const host = url.hostname;
  const isPrivate = PRIVATE_HOST_PATTERNS.some((re) => re.test(host));

  if (process.env.NODE_ENV !== 'production' && process.env.PORTAL_DEV_CORS === '1') {
    return url.protocol === 'https:' || url.protocol === 'http:';
  }

  if (url.protocol !== 'https:') return false;
  return !isPrivate;
}

/**
 * One outbound GET, hard-pinned to `origin`.
 *
 * SSRF GUARD (audit: «SSRF в fetchSitePages: redirect: 'follow', без allowlist
 * хоста/протокола/приватных IP, 61 исходящий запрос на вызов, результат
 * частично отдаётся клиенту»). Three properties, and all three are needed:
 *
 *  • `redirect: 'manual'` — with `follow`, the client's own site (which the
 *    client controls, and which they can make redirect anywhere) was enough to
 *    turn each of these 61 requests into a fetch of `http://169.254.169.254/…`
 *    or `http://127.0.0.1:9000/api/...`, with the response body partially
 *    reflected back through `fieldPages`. A 3xx now simply yields null.
 *  • the origin pin — every URL this function is called with is built from the
 *    DB-stored siteUrl, and this asserts that invariant at the point of use
 *    rather than trusting each of the four call sites to have preserved it.
 *  • `isFetchableOrigin` — refuses https-only, non-private targets, so even a
 *    siteUrl provisioned as `http://127.0.0.1:9000` cannot be used to make the
 *    portal read its own loopback services.
 */
async function fetchText(url: string, origin: string): Promise<string | null> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return null;
  }
  if (target.origin !== origin || !isFetchableOrigin(target.origin)) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(target.toString(), {
      signal: controller.signal,
      redirect: 'manual',
    });
    // `redirect: 'manual'` surfaces a 3xx as an ordinary (non-ok) response
    // rather than following it — nothing to read, and deliberately so.
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(body);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Run `fn` over `items` with at most `limit` in flight. */
async function mapLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
}
