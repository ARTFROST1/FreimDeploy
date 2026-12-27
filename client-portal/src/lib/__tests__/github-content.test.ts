import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  readRateLimit,
  isRateLimitLow,
  resetRateLimitWarnThrottle,
  getFileContents,
  putFileContents,
  putBinaryFileContents,
  getBinaryFileContents,
  listDirectory,
  deleteFileContents,
  GithubConflictError,
  GithubNotFoundError,
  AssetTooLargeError,
  withContentRoot,
} from '../github-content.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('withContentRoot repository boundary', () => {
  it.each(['../secret', 'src/../secret', '/etc/passwd', 'src\\secret', 'src/%2e%2e/secret'])(
    'rejects non-canonical path %s',
    (path) => expect(() => withContentRoot('website', path)).toThrow(/Invalid repository path/),
  );

  it('prefixes a canonical site-relative path', () => {
    expect(withContentRoot('website', 'src/content/home.json')).toBe(
      'website/src/content/home.json',
    );
  });
});

describe('getFileContents', () => {
  it('decodes base64 content and returns the blob sha', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          content: Buffer.from('[{"id":"a"}]').toString('base64'),
          encoding: 'base64',
          sha: 'deadbeef',
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await getFileContents(
      'acme',
      'demo',
      'src/content/home/faq.json',
      'main',
      'pat123',
    );

    expect(result).toEqual({ content: '[{"id":"a"}]', sha: 'deadbeef' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://api.github.com/repos/acme/demo/contents/src/content/home/faq.json?ref=main',
    );
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer pat123');
  });

  it('throws on a non-OK response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not found', { status: 404 })));
    await expect(getFileContents('acme', 'demo', 'missing.json', 'main', 'pat123')).rejects.toThrow(
      /404/,
    );
  });
});

describe('putFileContents', () => {
  it('base64-encodes the new content and sends the previous sha', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await putFileContents(
      'acme',
      'demo',
      'src/content/home/faq.json',
      'main',
      'pat123',
      '[{"id":"a"}]',
      'oldsha',
      'content: update faq via CMS portal',
    );

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/acme/demo/contents/src/content/home/faq.json');
    expect(init.method).toBe('PUT');
    const body = JSON.parse(init.body as string) as Record<string, string>;
    expect(body['sha']).toBe('oldsha');
    expect(Buffer.from(body['content']!, 'base64').toString('utf-8')).toBe('[{"id":"a"}]');
  });

  it('raises a clear conflict message on a 409/422 (stale sha)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('conflict', { status: 409 })));
    await expect(
      putFileContents('acme', 'demo', 'f.json', 'main', 'pat', '{}', 'oldsha', 'msg'),
    ).rejects.toThrow(/изменился/);
  });
});

describe('putBinaryFileContents', () => {
  it('base64-encodes raw bytes without corrupting a non-utf8 sequence, and omits sha when undefined', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    // 0xff 0xd8 0xff 0xe0 — a JPEG SOI + APP0 marker. Not valid utf-8 (0xff
    // is never a valid utf-8 lead byte), so round-tripping it through
    // `Buffer.from(str, 'utf-8').toString('base64')` (what putFileContents
    // does) would silently replace bytes with U+FFFD and corrupt the file —
    // putBinaryFileContents must base64-encode the Buffer directly instead.
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

    await putBinaryFileContents(
      'acme',
      'demo',
      'public/images/cms/x.jpg',
      'main',
      'pat123',
      bytes,
      undefined,
      'content: add image via CMS portal',
    );

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/acme/demo/contents/public/images/cms/x.jpg');
    expect(init.method).toBe('PUT');
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body['sha']).toBeUndefined();
    expect(Buffer.from(body['content'] as string, 'base64')).toEqual(bytes);
  });

  it('sends the previous sha when given one (retry-after-conflict path)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await putBinaryFileContents(
      'acme',
      'demo',
      'public/images/cms/x.jpg',
      'main',
      'pat123',
      Buffer.from([1, 2, 3]),
      'existing-sha',
      'content: add image via CMS portal',
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body['sha']).toBe('existing-sha');
  });

  it('raises a GithubConflictError with a neutral (non-"form") message on a 409/422', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('conflict', { status: 422 })));

    const call = putBinaryFileContents(
      'acme',
      'demo',
      'public/images/cms/x.jpg',
      'main',
      'pat',
      Buffer.from([1, 2, 3]),
      undefined,
      'msg',
    );

    await expect(call).rejects.toBeInstanceOf(GithubConflictError);
    await expect(
      putBinaryFileContents(
        'acme',
        'demo',
        'public/images/cms/x.jpg',
        'main',
        'pat',
        Buffer.from([1, 2, 3]),
        undefined,
        'msg',
      ),
    ).rejects.toThrow(/Конфликт версий/);
  });
});

describe('getBinaryFileContents', () => {
  const MAX_BYTES = 10 * 1024 * 1024;

  it('запрашивает raw-представление и отдаёт байты', async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(bytes, { status: 200, headers: { 'Content-Type': 'image/png' } }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const out = await getBinaryFileContents(
      'acme',
      'demo',
      'src/assets/cms/x.png',
      'main',
      'pat',
      MAX_BYTES,
    );

    expect(out.equals(bytes)).toBe(true);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      'https://api.github.com/repos/acme/demo/contents/src/assets/cms/x.png?ref=main',
    );
    expect((init as RequestInit).headers).toMatchObject({
      Accept: 'application/vnd.github.raw',
      Authorization: 'Bearer pat',
    });
  });

  it('404 превращается в GithubNotFoundError, а не в общий Error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('{}', { status: 404, statusText: 'Not Found' })),
    );
    await expect(
      getBinaryFileContents('acme', 'demo', 'src/assets/cms/nope.png', 'main', 'pat', MAX_BYTES),
    ).rejects.toBeInstanceOf(GithubNotFoundError);
  });

  it('прочие ошибки GitHub остаются обычным Error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('{}', { status: 500, statusText: 'Server Error' })),
    );
    await expect(
      getBinaryFileContents('acme', 'demo', 'src/assets/cms/x.png', 'main', 'pat', MAX_BYTES),
    ).rejects.toThrow(/500/);
  });

  it('отвергает файл по Content-Length ДО чтения тела — arrayBuffer() не вызывается', async () => {
    // Body deliberately left empty/null: a real over-limit response would
    // have a huge body, but the whole point of the fix is that we must never
    // read it — asserting on a spy over arrayBuffer() proves that, without
    // this test itself needing to allocate anything large.
    const res = new Response(null, {
      status: 200,
      headers: { 'content-length': String(MAX_BYTES + 1) },
    });
    const arrayBufferSpy = vi.spyOn(res, 'arrayBuffer');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res));

    await expect(
      getBinaryFileContents('acme', 'demo', 'src/assets/cms/big.png', 'main', 'pat', MAX_BYTES),
    ).rejects.toBeInstanceOf(AssetTooLargeError);
    expect(arrayBufferSpy).not.toHaveBeenCalled();
  });

  it('без Content-Length — фолбэк проверяет длину после буферизации', async () => {
    // Node's fetch Response never sets Content-Length on its own for a
    // Buffer/Uint8Array body — this is the realistic shape of "header
    // missing", not a contrived one.
    const bytes = Buffer.alloc(11);
    const res = new Response(bytes, { status: 200 });
    expect(res.headers.get('content-length')).toBeNull();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res));

    await expect(
      getBinaryFileContents('acme', 'demo', 'src/assets/cms/big.png', 'main', 'pat', 5),
    ).rejects.toBeInstanceOf(AssetTooLargeError);
  });

  it('в пределах лимита — Content-Length не мешает обычному пути', async () => {
    const bytes = Buffer.from([1, 2, 3]);
    const res = new Response(bytes, {
      status: 200,
      headers: { 'content-length': String(bytes.length) },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res));

    const out = await getBinaryFileContents(
      'acme',
      'demo',
      'src/assets/cms/small.png',
      'main',
      'pat',
      MAX_BYTES,
    );
    expect(out.equals(bytes)).toBe(true);
  });
});

describe('listDirectory', () => {
  it('возвращает только файлы, отфильтровывая подкаталоги', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          { name: 'faq.json', path: 'src/content/home/faq.json', sha: 'sha1', type: 'file' },
          { name: 'nested', path: 'src/content/home/nested', sha: 'sha2', type: 'dir' },
          { name: 'about.json', path: 'src/content/home/about.json', sha: 'sha3', type: 'file' },
        ]),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await listDirectory('acme', 'demo', 'src/content/home', 'main', 'pat123');

    expect(result).toEqual([
      { name: 'faq.json', path: 'src/content/home/faq.json', sha: 'sha1' },
      { name: 'about.json', path: 'src/content/home/about.json', sha: 'sha3' },
    ]);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/acme/demo/contents/src/content/home?ref=main');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer pat123');
  });

  it('404 (каталог не существует) превращается в пустой список', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(new Response('not found', { status: 404, statusText: 'Not Found' })),
    );

    const result = await listDirectory('acme', 'demo', 'src/content/missing', 'main', 'pat123');

    expect(result).toEqual([]);
  });

  /**
   * §5.3: путь из контракта, указывающий на ФАЙЛ, возвращает объект, а не
   * массив — `body.filter` кидал сырой TypeError, и клиент видел пустую 500
   * вместо «в схеме сайта неверный dir».
   */
  it('путь оказался файлом — объяснимая ошибка, а не TypeError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            name: 'products.json',
            path: 'src/content/products.json',
            sha: 'sha1',
            type: 'file',
          }),
          { status: 200 },
        ),
      ),
    );

    await expect(
      listDirectory('acme', 'demo', 'src/content/products.json', 'main', 'pat123'),
    ).rejects.toThrow(/не каталог, а файл/);
  });

  /** Потолок Contents API — 1000 записей, без флага и без ошибки. Молчаливо
   *  усечённый листинг притворяется полным каталогом. */
  it('на потолке в 1000 записей предупреждает об усечении', async () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({
      name: `p${i}.md`,
      path: `src/content/products/p${i}.md`,
      sha: `sha${i}`,
      type: 'file',
    }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(many))));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await listDirectory('acme', 'demo', 'src/content/products', 'main', 'pat123');

    expect(result).toHaveLength(1000);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('УСЕЧЁН'));
    warn.mockRestore();
  });

  it('прочие ошибки GitHub остаются обычным Error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('boom', { status: 500, statusText: 'Server Error' })),
    );

    await expect(
      listDirectory('acme', 'demo', 'src/content/home', 'main', 'pat123'),
    ).rejects.toThrow(/500/);
  });
});

describe('deleteFileContents', () => {
  it('шлёт DELETE с message/sha/branch в теле', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await deleteFileContents(
      'acme',
      'demo',
      'src/content/home/faq.json',
      'main',
      'pat123',
      'oldsha',
      'content: delete faq via CMS portal',
    );

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/acme/demo/contents/src/content/home/faq.json');
    expect(init.method).toBe('DELETE');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer pat123');
    const body = JSON.parse(init.body as string) as Record<string, string>;
    expect(body).toEqual({
      message: 'content: delete faq via CMS portal',
      sha: 'oldsha',
      branch: 'main',
    });
  });

  it('раскрывает GithubConflictError на 409/422 с нейтральным RU-текстом', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('conflict', { status: 422 })));

    const call = deleteFileContents(
      'acme',
      'demo',
      'src/content/home/faq.json',
      'main',
      'pat',
      'oldsha',
      'msg',
    );

    await expect(call).rejects.toBeInstanceOf(GithubConflictError);
    await expect(
      deleteFileContents(
        'acme',
        'demo',
        'src/content/home/faq.json',
        'main',
        'pat',
        'oldsha',
        'msg',
      ),
    ).rejects.toThrow(/Конфликт версий в репозитории — обновите список и попробуйте ещё раз/);
  });

  it('раскрывает GithubConflictError и на 409', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('conflict', { status: 409 })));

    await expect(
      deleteFileContents(
        'acme',
        'demo',
        'src/content/home/faq.json',
        'main',
        'pat',
        'oldsha',
        'msg',
      ),
    ).rejects.toBeInstanceOf(GithubConflictError);
  });
});

/**
 * §5.3 (CMS-F4): остаток лимита GitHub был НЕВИДИМ — заголовки никто не читал,
 * и упереться в 5000 запросов на токен можно было молча: клиент видел «ошибка
 * загрузки» на каждом экране, а в журнале не было ни строчки о причине.
 */
describe('лимит GitHub', () => {
  const headers = (h: Record<string, string>) => new Response('{}', { headers: h }).headers;

  it('читает три заголовка лимита', () => {
    expect(
      readRateLimit(
        headers({
          'x-ratelimit-remaining': '4321',
          'x-ratelimit-limit': '5000',
          'x-ratelimit-reset': '1800000000',
        }),
      ),
    ).toEqual({ remaining: 4321, limit: 5000, resetAt: 1800000000 });
  });

  it('ответ без заголовков лимита — null, говорить не о чем', () => {
    expect(readRateLimit(headers({}))).toBeNull();
  });

  it('порог — десятая часть лимита, но не меньше 50', () => {
    expect(isRateLimitLow({ remaining: 600, limit: 5000, resetAt: null })).toBe(false);
    expect(isRateLimitLow({ remaining: 400, limit: 5000, resetAt: null })).toBe(true);
    // Маленький лимит: 10% = 6, но нижняя планка держит порог на 50.
    expect(isRateLimitLow({ remaining: 40, limit: 60, resetAt: null })).toBe(true);
  });

  it('на исходе лимита предупреждает один раз, а не на каждый запрос', async () => {
    resetRateLimitWarnThrottle();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const body = JSON.stringify({
      content: Buffer.from('[]').toString('base64'),
      encoding: 'base64',
      sha: 's',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(body, {
            status: 200,
            headers: { 'x-ratelimit-remaining': '7', 'x-ratelimit-limit': '5000' },
          }),
      ),
    );

    await getFileContents('acme', 'demo', 'a.json', 'main', 'pat');
    await getFileContents('acme', 'demo', 'b.json', 'main', 'pat');

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('остаток лимита 7 из 5000');
    warn.mockRestore();
    resetRateLimitWarnThrottle();
  });

  it('здоровый остаток молчит', async () => {
    resetRateLimitWarnThrottle();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'x-ratelimit-remaining': '4999', 'x-ratelimit-limit': '5000' },
          }),
      ),
    );

    await listDirectory('acme', 'demo', 'src/content/products', 'main', 'pat');

    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
