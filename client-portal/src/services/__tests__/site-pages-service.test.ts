import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fetchSitePages, clearSitePagesCache, isFetchableOrigin } from '../site-pages-service.js';

// A tiny fake site: sitemap-index → sitemap-0 → two pages, each with its own
// data-cms fields plus a shared header field. Sitemap <loc>s deliberately use
// a DIFFERENT host (example.com) than the site is fetched from — the service
// must key off pathname only.
const SITE = 'https://real-site.example.net';

const RESPONSES: Record<string, string> = {
  [`${SITE}/sitemap-index.xml`]:
    '<?xml version="1.0"?><sitemapindex><sitemap><loc>https://example.com/sitemap-0.xml</loc></sitemap></sitemapindex>',
  [`${SITE}/sitemap-0.xml`]:
    '<?xml version="1.0"?><urlset>' +
    '<url><loc>https://example.com/</loc></url>' +
    '<url><loc>https://example.com/about/</loc></url>' +
    '</urlset>',
  [`${SITE}/`]:
    '<html><body><nav><a href="/about/"></a></nav>' +
    '<h1 data-cms="navigation::title">T</h1>' +
    '<div data-cms="hero::heading">H</div></body></html>',
  [`${SITE}/about/`]:
    '<html><body><h1 data-cms="navigation::title">T</h1>' +
    '<p data-cms="about::intro">I</p></body></html>',
};

beforeEach(() => {
  clearSitePagesCache();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const body = RESPONSES[url];
      if (body === undefined) return new Response('not found', { status: 404 });
      return new Response(body, { status: 200 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchSitePages', () => {
  it('derives pages (pathnames only) and field→page map from sitemap + HTML', async () => {
    const { pages, fieldPages } = await fetchSitePages(SITE, 1000);

    // Pathnames from the sitemap, not example.com hosts; '/' always present.
    expect(pages).toEqual(['/', '/about/']);

    // A page-specific field maps to just its page…
    expect(fieldPages['hero::heading']).toEqual(['/']);
    expect(fieldPages['about::intro']).toEqual(['/about/']);
    // …a shared (header) field maps to every page it renders on, sorted.
    expect(fieldPages['navigation::title']).toEqual(['/', '/about/']);
  });

  it('memoises within the TTL and re-fetches after it', async () => {
    const spy = vi.mocked(fetch);
    await fetchSitePages(SITE, 1000);
    const callsAfterFirst = spy.mock.calls.length;
    await fetchSitePages(SITE, 1000 + 30_000); // within 60s TTL → cached
    expect(spy.mock.calls.length).toBe(callsAfterFirst);
    await fetchSitePages(SITE, 1000 + 61_000); // past TTL → refetch
    expect(spy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it('degrades to a single-page list when no sitemap is reachable', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response('nope', { status: 404 }));
    const { pages, fieldPages } = await fetchSitePages(`${SITE}-down`, 2000);
    expect(pages).toEqual(['/']);
    expect(fieldPages).toEqual({});
  });

  it('caps sitemap-index fan-out before fetching sub-sitemaps', async () => {
    const locs = Array.from(
      { length: 50 },
      (_, i) => `<sitemap><loc>${SITE}/sitemap-${i}.xml</loc></sitemap>`,
    ).join('');
    vi.mocked(fetch).mockImplementation(async (url: unknown) => {
      if (String(url) === `${SITE}/sitemap-index.xml`) {
        return new Response(`<sitemapindex>${locs}</sitemapindex>`, { status: 200 });
      }
      return new Response('<urlset></urlset>', { status: 200 });
    });

    await fetchSitePages(SITE, 3000);

    const subSitemapCalls = vi
      .mocked(fetch)
      .mock.calls.filter(([url]) => /sitemap-\d+\.xml$/.test(String(url)));
    expect(subSitemapCalls).toHaveLength(8);
  });

  it('drops an oversized sitemap response instead of buffering it all', async () => {
    vi.mocked(fetch).mockImplementation(async (url: unknown) => {
      if (String(url).endsWith('/sitemap-index.xml')) {
        return new Response('x'.repeat(1024 * 1024 + 1), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    await expect(fetchSitePages(SITE, 4000)).resolves.toEqual({ pages: ['/'], fieldPages: {} });
  });
});

/**
 * AUDIT: «SSRF в fetchSitePages: redirect: 'follow', без allowlist
 * хоста/протокола/приватных IP, 61 исходящий запрос на вызов, результат частично
 * отдаётся клиенту». The site being scanned is the CLIENT's own site, i.e. a
 * server they control — so "follow whatever it says" made each of those 61
 * requests a lever the client could point at cloud metadata or at the panel's
 * own loopback API, with the response body partially reflected back through
 * `fieldPages`.
 */
describe('isFetchableOrigin', () => {
  const saved = { nodeEnv: process.env.NODE_ENV, devCors: process.env.PORTAL_DEV_CORS };

  afterEach(() => {
    process.env.NODE_ENV = saved.nodeEnv;
    if (saved.devCors === undefined) delete process.env.PORTAL_DEV_CORS;
    else process.env.PORTAL_DEV_CORS = saved.devCors;
  });

  it('accepts a public https origin', () => {
    expect(isFetchableOrigin('https://demo.example.com')).toBe(true);
    expect(isFetchableOrigin('https://demo.example.com:8443')).toBe(true);
  });

  it('rejects plain http', () => {
    delete process.env.PORTAL_DEV_CORS;
    expect(isFetchableOrigin('http://demo.example.com')).toBe(false);
  });

  it('rejects loopback, private, link-local and metadata addresses', () => {
    for (const origin of [
      'https://localhost',
      'https://127.0.0.1',
      'https://127.1.2.3:9000',
      'https://10.0.0.5',
      'https://172.16.0.1',
      'https://172.31.255.254',
      'https://192.168.1.1',
      'https://169.254.169.254',
      'https://0.0.0.0',
      'https://[::1]',
      'https://[fc00::1]',
      'https://[fd12:3456::1]',
      'https://[fe80::1]',
    ]) {
      expect(isFetchableOrigin(origin), origin).toBe(false);
    }
  });

  it('accepts a public address that merely looks adjacent to a private range', () => {
    // 172.15/16 and 172.32/16 are OUTSIDE 172.16/12 — a sloppier check would
    // reject them and quietly break those clients.
    expect(isFetchableOrigin('https://172.15.0.1')).toBe(true);
    expect(isFetchableOrigin('https://172.32.0.1')).toBe(true);
    expect(isFetchableOrigin('https://192.169.1.1')).toBe(true);
  });

  it('rejects an unparseable origin instead of throwing', () => {
    expect(isFetchableOrigin('not a url')).toBe(false);
    expect(isFetchableOrigin('')).toBe(false);
  });

  it('relaxes to http only under the explicit dev flag, never on NODE_ENV alone', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.PORTAL_DEV_CORS;
    expect(isFetchableOrigin('http://localhost:4321')).toBe(false);

    process.env.PORTAL_DEV_CORS = '1';
    expect(isFetchableOrigin('http://localhost:4321')).toBe(true);

    // …and the flag is inert in production.
    process.env.NODE_ENV = 'production';
    expect(isFetchableOrigin('http://localhost:4321')).toBe(false);
  });
});

describe('fetchSitePages — SSRF guard', () => {
  it('makes no outbound request at all for a non-public siteUrl', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await fetchSitePages('http://169.254.169.254', 5000);

    expect(result).toEqual({ pages: ['/'], fieldPages: {} });
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does not follow redirects — a 3xx yields nothing', async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } }),
    );

    const result = await fetchSitePages(`${SITE}-redirects`, 6000);
    expect(result).toEqual({ pages: ['/'], fieldPages: {} });

    // Every call asked for manual redirect handling, so nothing downstream of a
    // 3xx was ever fetched.
    for (const call of vi.mocked(fetch).mock.calls) {
      expect((call[1] as RequestInit | undefined)?.redirect).toBe('manual');
    }
  });

  it('never fetches a URL outside the client’s own origin', async () => {
    // The sitemap points at a foreign host; only its PATHNAME may be used, and it
    // must be re-anchored to the client's origin.
    vi.mocked(fetch).mockImplementation(async (url: unknown) => {
      const href = String(url);
      if (href === `${SITE}/sitemap-index.xml`) {
        return new Response(
          '<sitemapindex><sitemap><loc>http://169.254.169.254/latest/meta-data.xml</loc></sitemap></sitemapindex>',
          { status: 200 },
        );
      }
      return new Response('nope', { status: 404 });
    });

    await fetchSitePages(SITE, 7000);

    for (const call of vi.mocked(fetch).mock.calls) {
      expect(String(call[0]).startsWith(SITE)).toBe(true);
    }
  });
});
