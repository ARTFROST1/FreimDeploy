import { describe, it, expect, vi, beforeEach } from 'vitest';
import { encrypt } from '../../lib/crypto.js';
import * as github from '../../lib/github-content.js';
import * as uploadService from '../upload-service.js';
import {
  getEntriesContract,
  listEntries,
  readEntry,
  writeEntry,
  deleteEntry,
  clearEntriesListingCache,
  EntryValidationError,
  NotFoundError,
  InvalidContractError,
  MAX_BODY_BYTES,
} from '../entries-service.js';
import {
  ImageMissingError,
  clearContentSchemaCache,
  clearCollectionValueCache,
} from '../content-service.js';
import type { PortalClient } from '../client-service.js';
import type { ContentSchemaDocument } from '../content-service.js';
import type { GetFileResult } from '../../lib/github-content.js';

const ENCRYPTION_KEY = 'k'.repeat(32);

function fakeClient(overrides: Partial<PortalClient> = {}): PortalClient {
  return {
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
    contentRoot: null,
    siteUrl: 'https://demo.example.com',
    mustChangePassword: false,
    totpSecret: null,
    totpEnabled: false,
    ...overrides,
  };
}

// Mirrors astro-starter's productSchema shape closely enough to exercise the
// bits entries-service touches: a required string field for the blank-check
// and instancePath tests, plus image/gallery fields (`format: 'image'`) to
// exercise the fd-upload commit path.
const PRODUCT_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    image: { type: 'string', format: 'image' },
    gallery: { type: 'array', items: { type: 'string', format: 'image' } },
  },
  required: ['title'],
};

// F-2: the owner approved moving products to `.md` as the canonical
// extension (the astro-starter side of that change lands separately, in
// the parallel catalog worktree). entries-service itself stays generic —
// `ext` always comes from the contract — but these fixtures use `.md` so
// the tests reflect what the real content.schema.json will say.
const PRODUCTS_CONTRACT = {
  label: 'Каталог товаров',
  dir: 'src/content/products',
  ext: '.md',
  routeBase: '/katalog',
  body: { enabled: true, format: 'markdown' as const, label: 'Подробное описание' },
  itemSchema: PRODUCT_ITEM_SCHEMA,
};

const SCHEMA_DOC: ContentSchemaDocument = {
  version: 1,
  collections: {},
  entries: { products: PRODUCTS_CONTRACT },
};

function schemaResponse(): GetFileResult {
  return { content: JSON.stringify(SCHEMA_DOC), sha: 'schema-sha' };
}

function schemaDocWithContract(
  overrides: Partial<typeof PRODUCTS_CONTRACT>,
): ContentSchemaDocument {
  return {
    version: 1,
    collections: {},
    entries: { products: { ...PRODUCTS_CONTRACT, ...overrides } },
  };
}

/**
 * Stubs `getFileContents` by PATH rather than by call order/count — every
 * function under test may or may not re-fetch content.schema.json
 * internally (e.g. `listEntries` fetches it independently of its callers),
 * and pinning to call order would make these tests fragile to that detail
 * instead of testing the actual observable behaviour.
 */
function mockGithubReads(byPath: Record<string, GetFileResult>) {
  return vi.spyOn(github, 'getFileContents').mockImplementation(async (_owner, _repo, path) => {
    const entry = byPath[path];
    if (!entry) throw new Error(`unexpected getFileContents path in test: ${path}`);
    return entry;
  });
}

beforeEach(() => {
  vi.restoreAllMocks();
  clearContentSchemaCache();
  clearCollectionValueCache();
  clearEntriesListingCache();
});

describe('getEntriesContract', () => {
  it('returns the contract for a declared entries collection', () => {
    expect(getEntriesContract(SCHEMA_DOC, 'products')).toEqual(PRODUCTS_CONTRACT);
  });

  it('returns null for a name absent from `entries` — including a `collections` name', () => {
    const doc: ContentSchemaDocument = {
      version: 1,
      collections: { faq: { kind: 'array', filePath: 'x.json', itemSchema: {} } },
      entries: { products: PRODUCTS_CONTRACT },
    };
    expect(getEntriesContract(doc, 'faq')).toBeNull();
    expect(getEntriesContract(doc, 'nope')).toBeNull();
  });

  it('returns null when `entries` is absent entirely (older content.schema.json)', () => {
    expect(getEntriesContract({ version: 1, collections: {} }, 'products')).toBeNull();
  });

  it('does not resolve a prototype-chain name to inherited junk', () => {
    expect(getEntriesContract(SCHEMA_DOC, 'constructor')).toBeNull();
  });
});

describe('entries contract validation (F-5, R-4)', () => {
  it('rejects a dir outside src/content/** before any directory listing, as InvalidContractError', async () => {
    mockGithubReads({
      'content.schema.json': {
        content: JSON.stringify(schemaDocWithContract({ dir: '.github/workflows' })),
        sha: 'x',
      },
    });
    const listDirSpy = vi.spyOn(github, 'listDirectory');

    await expect(listEntries(fakeClient(), ENCRYPTION_KEY, 'products')).rejects.toBeInstanceOf(
      InvalidContractError,
    );
    expect(listDirSpy).not.toHaveBeenCalled();
  });

  it('rejects a `..`-bearing dir even if it still starts with src/content', async () => {
    mockGithubReads({
      'content.schema.json': {
        content: JSON.stringify(schemaDocWithContract({ dir: 'src/content/../../etc' })),
        sha: 'x',
      },
    });
    await expect(listEntries(fakeClient(), ENCRYPTION_KEY, 'products')).rejects.toBeInstanceOf(
      InvalidContractError,
    );
  });

  it('rejects an ext outside the markdown allowlist, as InvalidContractError (not a bare Error — R-4)', async () => {
    mockGithubReads({
      'content.schema.json': {
        content: JSON.stringify(schemaDocWithContract({ ext: '.yml' })),
        sha: 'x',
      },
    });

    await expect(
      readEntry(fakeClient(), ENCRYPTION_KEY, 'products', 'okno-standart'),
    ).rejects.toBeInstanceOf(InvalidContractError);
  });
});

describe('writeEntry / readEntry — round trip', () => {
  it.each(['js', 'javascript', 'coffee', 'cson'])(
    'rejects executable/non-YAML %s frontmatter without evaluating it',
    async (language) => {
      mockGithubReads({
        'content.schema.json': schemaResponse(),
        'src/content/products/evil.md': {
          content: `---${language}\n({ title: "evil" })\n---\nbody`,
          sha: 'evil-sha',
        },
      });

      await expect(
        readEntry(fakeClient(), ENCRYPTION_KEY, 'products', 'evil'),
      ).rejects.toBeInstanceOf(InvalidContractError);
    },
  );

  it('serialises frontmatter+body via gray-matter, PUTs to <dir>/<slug><ext>, and readEntry parses it back', async () => {
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      // F-7: an update fetches the target file first to confirm it exists
      // and to compare `expectedSha` against its real current sha.
      'src/content/products/okno-standart.md': {
        content: '---\ntitle: Old\n---\n',
        sha: 'file-sha-1',
      },
    });
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    const result = await writeEntry(
      fakeClient(),
      ENCRYPTION_KEY,
      'products',
      'okno-standart',
      { title: 'Окно' },
      'Полное описание товара.',
      'file-sha-1',
    );

    expect(result).toEqual({ slug: 'okno-standart' });
    expect(putSpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'src/content/products/okno-standart.md',
      'main',
      'ghp_pat',
      expect.stringContaining('title: Окно'),
      'file-sha-1',
      expect.any(String),
    );

    const writtenContent = putSpy.mock.calls[0]![5] as string;
    expect(writtenContent).toBe('---\ntitle: Окно\n---\nПолное описание товара.\n');

    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': { content: writtenContent, sha: 'file-sha-2' },
    });
    const entry = await readEntry(fakeClient(), ENCRYPTION_KEY, 'products', 'okno-standart');
    expect(entry).toEqual({
      slug: 'okno-standart',
      frontmatter: { title: 'Окно' },
      hasBody: true,
      sha: 'file-sha-2',
      body: 'Полное описание товара.\n',
    });
  });

  it('a write with no body produces a file with no body section, and readEntry reports hasBody:false', async () => {
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': {
        content: '---\ntitle: Old\n---\n',
        sha: 'file-sha-1',
      },
    });
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    await writeEntry(
      fakeClient(),
      ENCRYPTION_KEY,
      'products',
      'okno-standart',
      { title: 'Окно' },
      '',
      'file-sha-1',
    );

    const writtenContent = putSpy.mock.calls[0]![5] as string;
    expect(writtenContent).toBe('---\ntitle: Окно\n---\n\n');

    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': { content: writtenContent, sha: 'file-sha-2' },
    });
    const entry = await readEntry(fakeClient(), ENCRYPTION_KEY, 'products', 'okno-standart');
    expect(entry.hasBody).toBe(false);
    expect(entry.frontmatter).toEqual({ title: 'Окно' });
  });
});

// Замок решения владельца №2 (спека, задача 11 волны «блог»): снятие
// `.filter((e) => e.name.endsWith(contract.ext))` в entries-service.ts
// обязано валить этот тест — контракт объявляет один хвост (`.md`), и файл
// чужого расширения в том же каталоге (например, `.mdx` статья
// разработчика рядом с постами) не должен становиться видимым порталу
// просто потому, что у него валидный слаг.
describe('listEntries — контракт видит только contract.ext (владелец, спека №2)', () => {
  it('листинг не видит .mdx: разработческие статьи не доступны порталу', async () => {
    const files = [
      { name: 'welcome.md', path: 'src/content/products/welcome.md', sha: 'sha-md' },
      {
        name: 'sravnenie.mdx',
        path: 'src/content/products/sravnenie.mdx',
        sha: 'sha-mdx',
      },
      // `.mdx` (4 символа) длиннее contract.ext (`.md`, 3 символа) — срез
      // "имя минус длину contract.ext" у него ВСЕГДА попадает на точку
      // расширения (`sravnenie.`) и сам по себе проваливает SLUG_RE, так что
      // .mdx выше отсеялся бы даже без фильтра по `endsWith`. Этот файл — с
      // расширением ТОЙ ЖЕ длины, что и `.md`, — специально закрывает эту
      // дыру в тесте: срез `notes.ts` минус 3 символа даёт `notes`,
      // валидный слаг, так что без `endsWith(contract.ext)` он попал бы в
      // листинг как отдельная запись, а не был бы отфильтрован заодно со
      // слагом.
      { name: 'notes.ts', path: 'src/content/products/notes.ts', sha: 'sha-ts' },
    ];
    const getFileSpy = mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/welcome.md': {
        content: '---\ntitle: Welcome\n---\n',
        sha: 'sha-md',
      },
    });
    vi.spyOn(github, 'listDirectory').mockResolvedValue(files);

    const summaries = await listEntries(fakeClient(), ENCRYPTION_KEY, 'products');

    expect(summaries.map((e) => e.slug)).toEqual(['welcome']);
    // Ни .mdx, ни .ts не должны даже фетчиться — только schema.json и welcome.md.
    expect(getFileSpy).toHaveBeenCalledTimes(2);
  });
});

describe('writeEntry — body cannot inject frontmatter (F-1, CRITICAL)', () => {
  it('a body opening with its own --- fence does not contaminate the committed frontmatter, and is preserved verbatim', async () => {
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': { content: '---\ntitle: Old\n---\n', sha: 'sha1' },
    });
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    const evilBody = '---\ndescription: evil\n---\nActual body text.';

    await writeEntry(
      fakeClient(),
      ENCRYPTION_KEY,
      'products',
      'okno-standart',
      { title: 'Окно' },
      evilBody,
      'sha1',
    );

    const writtenContent = putSpy.mock.calls[0]![5] as string;

    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': { content: writtenContent, sha: 'sha2' },
    });
    const entry = await readEntry(fakeClient(), ENCRYPTION_KEY, 'products', 'okno-standart');

    // The ONLY frontmatter field is the one that was actually validated —
    // `description` from the body's fake fence must never appear.
    expect(entry.frontmatter).toEqual({ title: 'Окно' });
    expect(Object.hasOwn(entry.frontmatter, 'description')).toBe(false);
    // The body is preserved byte-for-byte (gray-matter appends a trailing
    // newline if one wasn't already there).
    expect(entry.body).toBe(evilBody + '\n');
  });
});

describe('writeEntry — empty frontmatter is rejected outright (R-2)', () => {
  it('an empty frontmatter object with a fence-opening body throws EntryValidationError with zero PUTs', async () => {
    // No file-path mock needed: this fails validation before the update
    // existence-check ever runs (same ordering as the other validation
    // tests) — only content.schema.json is fetched.
    mockGithubReads({ 'content.schema.json': schemaResponse() });
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    // itemSchema here still requires `title`, so this ALSO fails on that —
    // the point is specifically that an empty object is rejected on its own
    // terms (`Object.keys(frontmatter).length === 0`), not merely that some
    // schema violation happens to catch it too. Asserted via the exact
    // fields array below, which contains ONLY the emptiness message.
    await expect(
      writeEntry(
        fakeClient(),
        ENCRYPTION_KEY,
        'products',
        'okno-standart',
        {},
        '---\ndescription: evil\n---\nActual body text.',
        'sha1',
      ),
    ).rejects.toBeInstanceOf(EntryValidationError);
    expect(putSpy).not.toHaveBeenCalled();
  });

  it('reports the emptiness message distinctly from a plain missing-required-field error', async () => {
    // A schema with NO required fields — this is the case the review
    // flagged as unreachable for products (title is required there) but
    // reachable for a generic/future contract with none.
    const openSchema = { type: 'object', properties: {}, additionalProperties: true };
    const doc: ContentSchemaDocument = {
      version: 1,
      collections: {},
      entries: { products: { ...PRODUCTS_CONTRACT, itemSchema: openSchema } },
    };
    mockGithubReads({ 'content.schema.json': { content: JSON.stringify(doc), sha: 'x' } });
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    try {
      await writeEntry(
        fakeClient(),
        ENCRYPTION_KEY,
        'products',
        'okno-standart',
        {},
        '---\ndescription: evil\n---\nActual body text.',
        'sha1',
      );
      expect.unreachable('expected writeEntry to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(EntryValidationError);
      expect((err as EntryValidationError).fields).toEqual([
        { path: '', message: 'Запись должна содержать хотя бы одно поле' },
      ]);
    }
    expect(putSpy).not.toHaveBeenCalled();
  });
});

// Замок контролёра (расширение брифа задачи 11 волны «блог»): дата в
// frontmatter обязана уезжать в файл КВОЧЕННОЙ строкой и приходить обратно
// строго строкой того же вида `YYYY-MM-DD` — измерено напрямую:
// `matter.stringify({ content }, { updated: '2026-01-15' })` даёт
// `updated: '2026-01-15'` В КАВЫЧКАХ, и `matter(...).data.updated`
// возвращает строку. Без кавычек это YAML timestamp, а не строка — парсер
// превратил бы значение в `Date`-объект, который `z.iso.date()` стартера
// отвергает: сборка клиентского сайта падала бы при КАЖДОМ сохранении
// поста. Этот тест ловит именно молчаливую смену сериализатора или его
// настроек (например, замену gray-matter на голый js-yaml, или смену опций
// `stringify`), которая сняла бы кавычки, а не саму логику дат как таковую.
// Парный замок — в astro-starter, на кавычки вокруг дат в демо-постах.
describe('writeEntry / readEntry — дата остаётся строкой YYYY-MM-DD после round-trip (контролёр)', () => {
  it('дата в frontmatter уезжает в кавычках и возвращается строкой, не Date', async () => {
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': {
        content: '---\ntitle: Old\n---\n',
        sha: 'file-sha-1',
      },
    });
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    await writeEntry(
      fakeClient(),
      ENCRYPTION_KEY,
      'products',
      'okno-standart',
      { title: 'Окно', updated: '2026-01-15' },
      '',
      'file-sha-1',
    );

    const writtenContent = putSpy.mock.calls[0]![5] as string;
    // Без кавычек YAML читает это как timestamp, а не строку — ровно тот
    // сценарий, который ронял бы сборку сайта.
    expect(writtenContent).toMatch(/updated: ['"]2026-01-15['"]/);

    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': { content: writtenContent, sha: 'file-sha-2' },
    });
    const entry = await readEntry(fakeClient(), ENCRYPTION_KEY, 'products', 'okno-standart');

    expect(typeof entry.frontmatter['updated']).toBe('string');
    expect(entry.frontmatter['updated']).toBe('2026-01-15');
  });
});

describe('parseMarkdown — no shared mutable frontmatter object (F-3)', () => {
  it('two reads of identical file content return independent frontmatter objects', async () => {
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': { content: '---\ntitle: A\n---\nBody', sha: 'sha1' },
    });

    const first = await readEntry(fakeClient(), ENCRYPTION_KEY, 'products', 'okno-standart');
    (first.frontmatter as Record<string, unknown>)['title'] = 'MUTATED';

    const second = await readEntry(fakeClient(), ENCRYPTION_KEY, 'products', 'okno-standart');
    expect(second.frontmatter).toEqual({ title: 'A' });
  });
});

describe('writeEntry — slug creation', () => {
  it('slug=null derives a unique slug from frontmatter.title via translit', async () => {
    mockGithubReads({ 'content.schema.json': schemaResponse() });
    vi.spyOn(github, 'listDirectory').mockResolvedValue([]); // empty catalog
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    const result = await writeEntry(
      fakeClient(),
      ENCRYPTION_KEY,
      'products',
      null,
      { title: 'Окно «Стандарт»' },
      '',
    );

    expect(result).toEqual({ slug: 'okno-standart' });
    expect(putSpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'src/content/products/okno-standart.md',
      'main',
      'ghp_pat',
      expect.any(String),
      undefined, // no sha on create
      expect.any(String),
    );
  });

  it('a slug collision with an existing entry in the listing appends -2', async () => {
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': {
        content: '---\ntitle: Existing\n---\n',
        sha: 'irrelevant',
      },
    });
    vi.spyOn(github, 'listDirectory').mockResolvedValue([
      {
        name: 'okno-standart.md',
        path: 'src/content/products/okno-standart.md',
        sha: 'existing-sha',
      },
    ]);
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    const result = await writeEntry(
      fakeClient(),
      ENCRYPTION_KEY,
      'products',
      null,
      { title: 'Окно «Стандарт»' },
      '',
    );

    expect(result).toEqual({ slug: 'okno-standart-2' });
    expect(putSpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'src/content/products/okno-standart-2.md',
      'main',
      'ghp_pat',
      expect.any(String),
      undefined,
      expect.any(String),
    );
  });
});

// CMS-F1 (Les-Mubles, 2026-08-17): contentRoot клиента (сайт в подкаталоге
// монорепы) обязан префиксовать КАЖДОЕ обращение к репозиторию — и листинг
// каталога, и чтение/запись файла записи. Пути контракта при этом остаются
// site-root-относительными.
describe('contentRoot — монорепо-клиент', () => {
  it('listEntries листит <contentRoot>/<dir>, writeEntry пишет в <contentRoot>/<dir>/<slug><ext>', async () => {
    const monorepoClient = fakeClient({ contentRoot: 'website' });
    mockGithubReads({
      'website/content.schema.json': schemaResponse(),
      'website/src/content/products/okno-standart.md': {
        content: '---\ntitle: Old\n---\n',
        sha: 'file-sha-1',
      },
    });
    const listDirSpy = vi.spyOn(github, 'listDirectory').mockResolvedValue([
      {
        name: 'okno-standart.md',
        path: 'website/src/content/products/okno-standart.md',
        sha: 'file-sha-1',
      },
    ]);
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    const listed = await listEntries(monorepoClient, ENCRYPTION_KEY, 'products');
    expect(listDirSpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'website/src/content/products',
      'main',
      'ghp_pat',
    );
    expect(listed).toEqual([
      { slug: 'okno-standart', frontmatter: { title: 'Old' }, hasBody: false, sha: 'file-sha-1' },
    ]);

    await writeEntry(
      monorepoClient,
      ENCRYPTION_KEY,
      'products',
      'okno-standart',
      { title: 'Окно' },
      'Описание.',
      'file-sha-1',
    );
    expect(putSpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'website/src/content/products/okno-standart.md',
      'main',
      'ghp_pat',
      expect.stringContaining('title: Окно'),
      'file-sha-1',
      expect.any(String),
    );
  });
});

describe('writeEntry — create path bypasses the listing cache (F-8, R-3a)', () => {
  it('a stale cached empty listing does not stop a genuine collision from being detected', async () => {
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': {
        content: '---\ntitle: Existing\n---\n',
        sha: 'existing-sha',
      },
    });
    // First call (the warm-up below) sees an empty catalog; the second
    // (inside writeEntry's create path) sees the real, colliding entry.
    // If the create path reused the cache instead of re-listing, it would
    // never observe this second value at all.
    const listDirSpy = vi
      .spyOn(github, 'listDirectory')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          name: 'okno-standart.md',
          path: 'src/content/products/okno-standart.md',
          sha: 'existing-sha',
        },
      ]);
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    // Warm the cache with a stale "nothing exists yet" snapshot.
    await listEntries(fakeClient(), ENCRYPTION_KEY, 'products');

    const result = await writeEntry(
      fakeClient(),
      ENCRYPTION_KEY,
      'products',
      null,
      { title: 'Окно «Стандарт»' },
      '',
    );

    // A mutant that read the (stale, empty) cache instead of re-listing
    // would produce 'okno-standart' here — the collision would go
    // undetected. This is the exact snapshot the cache-hit path would have
    // reused, so it can only pass if the create path actually re-fetched.
    expect(result).toEqual({ slug: 'okno-standart-2' });
    expect(listDirSpy).toHaveBeenCalledTimes(2);
    expect(putSpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'src/content/products/okno-standart-2.md',
      'main',
      'ghp_pat',
      expect.any(String),
      undefined,
      expect.any(String),
    );
  });
});

describe('writeEntry — update path validates the target exists (F-7)', () => {
  it('updating a slug with no backing file throws NotFoundError, not a silent create', async () => {
    vi.spyOn(github, 'getFileContents').mockImplementation(async (_owner, _repo, path) => {
      if (path === 'content.schema.json') return schemaResponse();
      throw new github.GithubNotFoundError('nope');
    });
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    await expect(
      writeEntry(
        fakeClient(),
        ENCRYPTION_KEY,
        'products',
        'ghost-product',
        { title: 'Окно' },
        '',
        'sha1',
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(putSpy).not.toHaveBeenCalled();
  });

  it('an expectedSha that does not match the real current sha throws GithubConflictError before any PUT', async () => {
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': {
        content: '---\ntitle: Окно\n---\n',
        sha: 'real-current-sha',
      },
    });
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    await expect(
      writeEntry(
        fakeClient(),
        ENCRYPTION_KEY,
        'products',
        'okno-standart',
        { title: 'Окно' },
        '',
        'stale-sha-from-an-old-read',
      ),
    ).rejects.toBeInstanceOf(github.GithubConflictError);
    expect(putSpy).not.toHaveBeenCalled();
  });

  it('omitting expectedSha on an update uses the real current sha with no conflict', async () => {
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': {
        content: '---\ntitle: Окно\n---\n',
        sha: 'real-current-sha',
      },
    });
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    await writeEntry(
      fakeClient(),
      ENCRYPTION_KEY,
      'products',
      'okno-standart',
      { title: 'Окно' },
      '',
    );

    expect(putSpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'src/content/products/okno-standart.md',
      'main',
      'ghp_pat',
      expect.any(String),
      'real-current-sha',
      expect.any(String),
    );
  });
});

describe('writeEntry — validation', () => {
  it('rejects a blank required frontmatter field, RU text bound to /title, and never PUTs', async () => {
    mockGithubReads({ 'content.schema.json': schemaResponse() });
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    try {
      await writeEntry(
        fakeClient(),
        ENCRYPTION_KEY,
        'products',
        'okno-standart',
        { title: '' },
        '',
        'sha1',
      );
      expect.unreachable('expected writeEntry to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(EntryValidationError);
      expect((err as EntryValidationError).fields).toEqual([
        { path: '/title', message: 'обязательное поле' },
      ]);
    }
    expect(putSpy).not.toHaveBeenCalled();
  });

  it('rejects `</` in a frontmatter string, but the same sequence in the body is fine', async () => {
    mockGithubReads({ 'content.schema.json': schemaResponse() });
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    // Fails validation before the update-existence check ever runs — no
    // file-path mock needed for this call.
    await expect(
      writeEntry(
        fakeClient(),
        ENCRYPTION_KEY,
        'products',
        'okno-standart',
        { title: '</script><script>alert(1)</script>' },
        '',
        'sha1',
      ),
    ).rejects.toBeInstanceOf(EntryValidationError);
    expect(putSpy).not.toHaveBeenCalled();

    // The successful call below passes validation and reaches the
    // update-existence check, so it needs the file-path mock.
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': { content: '---\ntitle: Old\n---\n', sha: 'sha1' },
    });
    await writeEntry(
      fakeClient(),
      ENCRYPTION_KEY,
      'products',
      'okno-standart',
      { title: 'Окно' },
      'Текст с </тегом> внутри — это нормально в теле.',
      'sha1',
    );
    expect(putSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects a body over 64KB without any PUT', async () => {
    mockGithubReads({ 'content.schema.json': schemaResponse() });
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    const bigBody = 'a'.repeat(MAX_BODY_BYTES + 1);
    try {
      await writeEntry(
        fakeClient(),
        ENCRYPTION_KEY,
        'products',
        'okno-standart',
        { title: 'Окно' },
        bigBody,
        'sha1',
      );
      expect.unreachable('expected writeEntry to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(EntryValidationError);
      expect((err as EntryValidationError).fields).toEqual([
        { path: '/body', message: `не больше ${MAX_BODY_BYTES} байт` },
      ]);
    }
    expect(putSpy).not.toHaveBeenCalled();
  });
});

// QA-9 (deep-hunt cheap fix): a draft is explicitly "not finished yet, fill
// in the rest later" — astro-starter's own build never sees a draft entry,
// so demanding every required field be present before it can even be SAVED
// defeats the whole point of drafts existing. Publishing (draft: false or
// absent) still gets the full check.
describe('writeEntry — draft relaxes required fields, publish still enforces them (QA-9)', () => {
  // Distinct from the file-level PRODUCT_ITEM_SCHEMA (`required: ['title']`
  // only) — these tests specifically need a field that's BOTH required AND
  // legitimately omittable in a draft, so `image` joins `title` here.
  const REQUIRE_IMAGE_SCHEMA = {
    ...PRODUCT_ITEM_SCHEMA,
    required: ['title', 'image'],
  };

  function mockRequireImageSchema() {
    mockGithubReads({
      'content.schema.json': {
        content: JSON.stringify(schemaDocWithContract({ itemSchema: REQUIRE_IMAGE_SCHEMA })),
        sha: 'schema-sha',
      },
    });
  }

  it('saves a draft (draft: true) with no `image` at all — required-field checks are skipped', async () => {
    mockRequireImageSchema();
    vi.spyOn(github, 'listDirectory').mockResolvedValue([]); // empty catalog
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    const result = await writeEntry(
      fakeClient(),
      ENCRYPTION_KEY,
      'products',
      null,
      { title: 'Стул', draft: true },
      '',
    );

    expect(result).toEqual({ slug: 'stul' });
    expect(putSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects the SAME frontmatter (no `image`) when publishing (draft: false)', async () => {
    mockRequireImageSchema();
    vi.spyOn(github, 'listDirectory').mockResolvedValue([]);
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    try {
      await writeEntry(
        fakeClient(),
        ENCRYPTION_KEY,
        'products',
        null,
        { title: 'Стул', draft: false },
        '',
      );
      expect.unreachable('expected writeEntry to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(EntryValidationError);
      expect((err as EntryValidationError).fields).toEqual([
        { path: '/image', message: expect.any(String) },
      ]);
    }
    expect(putSpy).not.toHaveBeenCalled();
  });

  it('a draft still rejects a PRESENT but malformed value — skipRequired only relaxes absence', async () => {
    // Built directly as a `ContentSchemaDocument` (not via
    // `schemaDocWithContract`, whose `itemSchema` override is typed as the
    // NARROW literal type of `PRODUCT_ITEM_SCHEMA` — this fixture's shape
    // legitimately differs from it, e.g. a `id` property that schema never had).
    const idPatternSchemaDoc: ContentSchemaDocument = {
      version: 1,
      collections: {},
      entries: {
        products: {
          ...PRODUCTS_CONTRACT,
          itemSchema: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              id: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' },
            },
            required: ['title', 'id'],
          },
        },
      },
    };
    mockGithubReads({
      'content.schema.json': { content: JSON.stringify(idPatternSchemaDoc), sha: 'schema-sha' },
    });
    vi.spyOn(github, 'listDirectory').mockResolvedValue([]);
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    // `id` IS present, but violates `pattern` — a draft must still catch
    // that (pattern/type/maxLength/`</` are about the VALUE being malformed
    // or dangerous, never merely "not filled in yet").
    try {
      await writeEntry(
        fakeClient(),
        ENCRYPTION_KEY,
        'products',
        null,
        { title: 'Стул', id: 'НЕ ВАЛИДНО!', draft: true },
        '',
      );
      expect.unreachable('expected writeEntry to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(EntryValidationError);
      expect((err as EntryValidationError).fields.map((f) => f.path)).toContain('/id');
    }
    expect(putSpy).not.toHaveBeenCalled();
  });
});

describe('readEntry — slug safety', () => {
  it('rejects a malformed slug as NotFoundError without making a single fetch', async () => {
    const getSpy = vi.spyOn(github, 'getFileContents');
    await expect(
      readEntry(fakeClient(), ENCRYPTION_KEY, 'products', '../evil'),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('maps a GithubNotFoundError on the file GET to NotFoundError', async () => {
    vi.spyOn(github, 'getFileContents').mockImplementation(async (_owner, _repo, path) => {
      if (path === 'content.schema.json') return schemaResponse();
      throw new github.GithubNotFoundError('nope');
    });

    await expect(
      readEntry(fakeClient(), ENCRYPTION_KEY, 'products', 'ghost-product'),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('writeEntry / deleteEntry — traversal slug safety (F-9)', () => {
  it('writeEntry (update path) rejects a traversal slug as NotFoundError without a single fetch', async () => {
    const getSpy = vi.spyOn(github, 'getFileContents');
    await expect(
      writeEntry(fakeClient(), ENCRYPTION_KEY, 'products', '../evil', { title: 'X' }, ''),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('deleteEntry rejects a traversal slug as NotFoundError without a single fetch', async () => {
    const getSpy = vi.spyOn(github, 'getFileContents');
    const listDirSpy = vi.spyOn(github, 'listDirectory');
    await expect(
      deleteEntry(fakeClient(), ENCRYPTION_KEY, 'products', '../evil'),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(getSpy).not.toHaveBeenCalled();
    expect(listDirSpy).not.toHaveBeenCalled();
  });
});

describe('writeEntry — fd-upload images', () => {
  it('commits fd-upload:// images referenced from image/gallery and rewrites the frontmatter values', async () => {
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': { content: '---\ntitle: Old\n---\n', sha: 'sha1' },
    });
    const putBinarySpy = vi.spyOn(github, 'putBinaryFileContents').mockResolvedValue(undefined);
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);
    vi.spyOn(uploadService, 'readUpload').mockImplementation((_clientId: string, name: string) => {
      if (name === 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.png') return Buffer.from('hero-bytes');
      if (name === 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.png') return Buffer.from('gallery-bytes');
      return null;
    });
    vi.spyOn(uploadService, 'deleteUpload').mockImplementation(() => {});

    const result = await writeEntry(
      fakeClient(),
      ENCRYPTION_KEY,
      'products',
      'okno-standart',
      {
        title: 'Окно',
        image: 'fd-upload://aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.png',
        gallery: ['fd-upload://bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.png'],
      },
      '',
      'sha1',
    );

    expect(result).toEqual({ slug: 'okno-standart' });
    expect(putBinarySpy).toHaveBeenCalledTimes(2);
    expect(putBinarySpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'public/images/cms/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.png',
      'main',
      'ghp_pat',
      Buffer.from('hero-bytes'),
      undefined,
      expect.any(String),
    );
    expect(putBinarySpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'public/images/cms/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.png',
      'main',
      'ghp_pat',
      Buffer.from('gallery-bytes'),
      undefined,
      expect.any(String),
    );

    const writtenContent = putSpy.mock.calls[0]![5] as string;
    expect(writtenContent).toContain('/images/cms/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.png');
    expect(writtenContent).toContain('/images/cms/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.png');
    expect(writtenContent).not.toContain('fd-upload://');
  });

  it('a missing referenced upload throws ImageMissingError before any PUT — image or JSON (F-9)', async () => {
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': { content: '---\ntitle: Old\n---\n', sha: 'sha1' },
    });
    const putBinarySpy = vi.spyOn(github, 'putBinaryFileContents').mockResolvedValue(undefined);
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);
    vi.spyOn(uploadService, 'readUpload').mockReturnValue(null);

    await expect(
      writeEntry(
        fakeClient(),
        ENCRYPTION_KEY,
        'products',
        'okno-standart',
        { title: 'Окно', image: 'fd-upload://11111111-1111-1111-1111-111111111111.png' },
        '',
        'sha1',
      ),
    ).rejects.toBeInstanceOf(ImageMissingError);

    expect(putBinarySpy).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();
  });
});

describe('deleteEntry', () => {
  it('deletes using the sha carried by the (listing-derived) EntrySummary, not a fresh fetch', async () => {
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': {
        content: '---\ntitle: Окно\n---\n',
        sha: 'per-file-get-sha',
      },
    });
    vi.spyOn(github, 'listDirectory').mockResolvedValue([
      {
        name: 'okno-standart.md',
        path: 'src/content/products/okno-standart.md',
        sha: 'listing-sha',
      },
    ]);
    const deleteSpy = vi.spyOn(github, 'deleteFileContents').mockResolvedValue(undefined);

    await deleteEntry(fakeClient(), ENCRYPTION_KEY, 'products', 'okno-standart');

    expect(deleteSpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'src/content/products/okno-standart.md',
      'main',
      'ghp_pat',
      'listing-sha',
      expect.any(String),
    );
  });

  /**
   * §5.3: удаление адресовало файл слугом и брало ЛЮБУЮ версию из листинга —
   * а листинг между показом формы и нажатием «Удалить» мог обновиться. Тогда
   * сносилась версия, которой удаляющий не видел, и молча.
   */
  it('sha, разошедшийся с листингом, — конфликт вместо тихого удаления чужой версии', async () => {
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': {
        content: '---\ntitle: Окно\n---\n',
        sha: 'listing-sha',
      },
    });
    vi.spyOn(github, 'listDirectory').mockResolvedValue([
      {
        name: 'okno-standart.md',
        path: 'src/content/products/okno-standart.md',
        sha: 'listing-sha',
      },
    ]);
    const deleteSpy = vi.spyOn(github, 'deleteFileContents').mockResolvedValue(undefined);

    await expect(
      deleteEntry(fakeClient(), ENCRYPTION_KEY, 'products', 'okno-standart', 'sha-из-формы'),
    ).rejects.toBeInstanceOf(github.GithubConflictError);
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('совпавший sha удаляет как обычно', async () => {
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': {
        content: '---\ntitle: Окно\n---\n',
        sha: 'listing-sha',
      },
    });
    vi.spyOn(github, 'listDirectory').mockResolvedValue([
      {
        name: 'okno-standart.md',
        path: 'src/content/products/okno-standart.md',
        sha: 'listing-sha',
      },
    ]);
    const deleteSpy = vi.spyOn(github, 'deleteFileContents').mockResolvedValue(undefined);

    await deleteEntry(fakeClient(), ENCRYPTION_KEY, 'products', 'okno-standart', 'listing-sha');

    expect(deleteSpy).toHaveBeenCalledTimes(1);
  });

  it('deleting a slug absent from the listing throws NotFoundError without a DELETE', async () => {
    mockGithubReads({ 'content.schema.json': schemaResponse() });
    vi.spyOn(github, 'listDirectory').mockResolvedValue([]);
    const deleteSpy = vi.spyOn(github, 'deleteFileContents').mockResolvedValue(undefined);

    await expect(
      deleteEntry(fakeClient(), ENCRYPTION_KEY, 'products', 'ghost'),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(deleteSpy).not.toHaveBeenCalled();
  });
});

describe('cache invalidation on GithubConflictError (F-4)', () => {
  it('writeEntry invalidates the listing cache on a conflict, so the very next listEntries re-fetches', async () => {
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/okno-standart.md': {
        content: '---\ntitle: Окно\n---\n',
        sha: 'sha-current',
      },
    });
    const listDirSpy = vi.spyOn(github, 'listDirectory').mockResolvedValue([]);
    vi.spyOn(github, 'putFileContents').mockRejectedValue(
      new github.GithubConflictError('conflict'),
    );

    // Warm the cache, then confirm it's actually warm (second call within
    // the TTL doesn't re-list).
    await listEntries(fakeClient(), ENCRYPTION_KEY, 'products');
    expect(listDirSpy).toHaveBeenCalledTimes(1);
    await listEntries(fakeClient(), ENCRYPTION_KEY, 'products');
    expect(listDirSpy).toHaveBeenCalledTimes(1);

    await expect(
      writeEntry(
        fakeClient(),
        ENCRYPTION_KEY,
        'products',
        'okno-standart',
        { title: 'Окно' },
        '',
        'sha-current',
      ),
    ).rejects.toBeInstanceOf(github.GithubConflictError);

    // The conflict must have dropped the cached listing — this call
    // re-lists instead of serving the (now stale) cached snapshot.
    await listEntries(fakeClient(), ENCRYPTION_KEY, 'products');
    expect(listDirSpy).toHaveBeenCalledTimes(2);
  });

  it('deleteEntry invalidates the listing cache on a conflict', async () => {
    mockGithubReads({
      'content.schema.json': schemaResponse(),
      // listEntries fetches each listed file's content for its frontmatter
      // — needed both times it actually runs (warm-up, and the re-list
      // after invalidation).
      'src/content/products/okno-standart.md': {
        content: '---\ntitle: Окно\n---\n',
        sha: 'listing-sha',
      },
    });
    const listDirSpy = vi.spyOn(github, 'listDirectory').mockResolvedValue([
      {
        name: 'okno-standart.md',
        path: 'src/content/products/okno-standart.md',
        sha: 'listing-sha',
      },
    ]);
    vi.spyOn(github, 'deleteFileContents').mockRejectedValue(
      new github.GithubConflictError('conflict'),
    );

    await listEntries(fakeClient(), ENCRYPTION_KEY, 'products');
    expect(listDirSpy).toHaveBeenCalledTimes(1);

    await expect(
      deleteEntry(fakeClient(), ENCRYPTION_KEY, 'products', 'okno-standart'),
    ).rejects.toBeInstanceOf(github.GithubConflictError);
    // deleteEntry's own internal listEntries lookup (for the sha) was
    // served from the still-warm cache — no extra listing yet.
    expect(listDirSpy).toHaveBeenCalledTimes(1);

    // The conflict dropped the cache — this re-lists.
    await listEntries(fakeClient(), ENCRYPTION_KEY, 'products');
    expect(listDirSpy).toHaveBeenCalledTimes(2);
  });
});

describe('listEntries — 30s listing cache', () => {
  it('memoises the directory listing within the TTL, and re-lists past it', async () => {
    mockGithubReads({ 'content.schema.json': schemaResponse() });
    const listDirSpy = vi.spyOn(github, 'listDirectory').mockResolvedValue([]);

    await listEntries(fakeClient(), ENCRYPTION_KEY, 'products', 1000);
    const callsAfterFirst = listDirSpy.mock.calls.length;
    expect(callsAfterFirst).toBe(1);

    await listEntries(fakeClient(), ENCRYPTION_KEY, 'products', 1000 + 20_000); // within 30s TTL
    expect(listDirSpy.mock.calls.length).toBe(callsAfterFirst);

    await listEntries(fakeClient(), ENCRYPTION_KEY, 'products', 1000 + 31_000); // past TTL
    expect(listDirSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
  });
});

describe('listEntries — bounded-concurrency listing preserves every entry and its order (F-6, R-3b)', () => {
  it('a listing larger than LISTING_CONCURRENCY returns every EntrySummary, in listing order', async () => {
    // 9 files > the concurrency cap (6) — exercises at least two waves of
    // the mapLimit worker pool, not just the single-batch case every other
    // test here happens to use.
    const files = Array.from({ length: 9 }, (_, i) => ({
      name: `product-${i}.md`,
      path: `src/content/products/product-${i}.md`,
      sha: `sha-${i}`,
    }));
    const byPath: Record<string, GetFileResult> = { 'content.schema.json': schemaResponse() };
    for (const f of files) {
      byPath[f.path] = { content: `---\ntitle: Товар ${f.name}\n---\n`, sha: f.sha };
    }
    mockGithubReads(byPath);
    vi.spyOn(github, 'listDirectory').mockResolvedValue(files);

    const summaries = await listEntries(fakeClient(), ENCRYPTION_KEY, 'products');

    expect(summaries).toHaveLength(9);
    // Order matches the listing, not fetch-completion order — mapLimit
    // writes into the result array by original index, not push order,
    // which is exactly what this asserts under real concurrent scheduling.
    expect(summaries.map((s) => s.slug)).toEqual(files.map((f) => f.name.replace('.md', '')));
    files.forEach((f, i) => {
      expect(summaries[i]).toEqual({
        slug: f.name.replace('.md', ''),
        frontmatter: { title: `Товар ${f.name}` },
        hasBody: false,
        sha: f.sha,
      });
    });
  });
});

describe('listEntries — invalid-slug files are skipped, not listed (final review cheap fix)', () => {
  it('drops a file whose name-minus-extension is not a valid slug, without fetching its content', async () => {
    const files = [
      { name: 'stul.md', path: 'src/content/products/stul.md', sha: 'sha-ok' },
      // Uppercase+spaces and an underscore both fail SLUG_RE
      // (`^[a-z0-9-]{1,64}$`) — a file like this reaching the list would
      // 404 the moment the client clicked its row (readEntry/writeEntry/
      // deleteEntry all reject it too).
      { name: 'Stul Broken.md', path: 'src/content/products/Stul Broken.md', sha: 'sha-bad-1' },
      { name: 'under_score.md', path: 'src/content/products/under_score.md', sha: 'sha-bad-2' },
    ];
    const getFileSpy = mockGithubReads({
      'content.schema.json': schemaResponse(),
      'src/content/products/stul.md': { content: '---\ntitle: Стул\n---\n', sha: 'sha-ok' },
    });
    vi.spyOn(github, 'listDirectory').mockResolvedValue(files);

    const summaries = await listEntries(fakeClient(), ENCRYPTION_KEY, 'products');

    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.slug).toBe('stul');
    // Only the valid file's content was ever fetched — the invalid ones
    // never even reach a network call.
    expect(getFileSpy).toHaveBeenCalledTimes(2); // schema + stul.md
  });
});

describe('listEntries — cache isolation between clients (F-9)', () => {
  it('does not share a cached listing across different client ids', async () => {
    mockGithubReads({ 'content.schema.json': schemaResponse() });
    const listDirSpy = vi.spyOn(github, 'listDirectory').mockResolvedValue([]);

    const client1 = fakeClient({ id: 'client1' });
    const client2 = fakeClient({ id: 'client2' });

    await listEntries(client1, ENCRYPTION_KEY, 'products');
    expect(listDirSpy).toHaveBeenCalledTimes(1);

    // Different client — must NOT be served client1's cached listing.
    await listEntries(client2, ENCRYPTION_KEY, 'products');
    expect(listDirSpy).toHaveBeenCalledTimes(2);

    // client1's own cache is untouched by client2's call.
    await listEntries(client1, ENCRYPTION_KEY, 'products');
    expect(listDirSpy).toHaveBeenCalledTimes(2);
  });
});

/**
 * CMS-F27 (живой прогон 2026-08-31): черновик, сохранённый ИЗ ФОРМЫ, ронял
 * сборку сайта.
 *
 * Цепочка. Форма товара управляемая: незаполненное поле она шлёт не
 * отсутствующим, а пустой строкой. Валидация портала черновику пустоту
 * прощает (CMS-F21) — и `""` спокойно ложится в репозиторий. А дальше файл
 * читает Astro, и его схема в ветке черновика делает поля НЕОБЯЗАТЕЛЬНЫМИ
 * (`productSchema.partial()`), но тип оставляет: `z.string().min(1)`
 * отвергает пустую строку так же, как принимает отсутствующее значение.
 * Сборка падала с `InvalidContentEntryDataError`, а по уроку CMS-F16 это
 * блокирует ВСЕ последующие публикации, пока запись не уберут.
 *
 * Поэтому проверяем не «валидация пропустила», а ЧТО ИМЕННО УЕХАЛО В
 * РЕПОЗИТОРИЙ — то есть тело `putFileContents`. Именно этот шаг и не был
 * покрыт: тесты валидатора смотрели на её вердикт, а не на записанный файл.
 */
describe('writeEntry — черновик не пишет пустых строк в репозиторий (CMS-F27)', () => {
  /** Шестой аргумент putFileContents — содержимое файла, ровно то, что уедет
   *  в репозиторий. Типизируем по тому, что реально используем. */
  const writtenBy = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls[0]![5] as string;

  function arrange() {
    mockGithubReads({ 'content.schema.json': schemaResponse() });
    // Создание записи (slug === null) само подбирает слаг по листингу каталога.
    vi.spyOn(github, 'listDirectory').mockResolvedValue([]);
    return vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);
  }

  it('пустые поля в файл не попадают вовсе', async () => {
    const putSpy = arrange();
    await writeEntry(
      fakeClient(),
      ENCRYPTION_KEY,
      'products',
      null,
      {
        title: 'Черновик',
        image: '',
        draft: true,
      },
      '',
    );
    const written = writtenBy(putSpy);
    expect(written).toContain('title: Черновик');
    expect(written).toContain('draft: true');
    // Ключа быть не должно совсем — не `image: ''`, а именно отсутствие.
    expect(written).not.toMatch(/image:/);
  });

  it('строка из одних пробелов — тоже «не заполнено»', async () => {
    const putSpy = arrange();
    await writeEntry(
      fakeClient(),
      ENCRYPTION_KEY,
      'products',
      null,
      {
        title: 'Черновик',
        image: '   ',
        draft: true,
      },
      '',
    );
    expect(writtenBy(putSpy)).not.toMatch(/image:/);
  });

  it('осмысленные «пустые» значения НЕ выкидываются — только строки', async () => {
    const putSpy = arrange();
    await writeEntry(
      fakeClient(),
      ENCRYPTION_KEY,
      'products',
      null,
      {
        title: 'Черновик',
        gallery: [],
        draft: true,
      },
      '',
    );
    const written = writtenBy(putSpy);
    // `[]` — это «галерея пуста», а не «поле не заполнено»: смысл разный.
    expect(written).toMatch(/gallery:/);
  });

  it('заполненные поля остаются на месте', async () => {
    const putSpy = arrange();
    await writeEntry(
      fakeClient(),
      ENCRYPTION_KEY,
      'products',
      null,
      {
        title: 'Черновик',
        image: 'cms/foto.png',
        draft: true,
      },
      '',
    );
    expect(writtenBy(putSpy)).toContain('image: cms/foto.png');
  });

  it('НЕ черновик чистке не подлежит — там пустая строка осмысленна и до сюда не дойдёт', async () => {
    const putSpy = arrange();
    await writeEntry(
      fakeClient(),
      ENCRYPTION_KEY,
      'products',
      null,
      {
        title: 'Опубликованный',
        image: '',
      },
      '',
    );
    // Публикация проходит полную валидацию; если запись вообще записалась —
    // пустая строка сохранена как есть, чистка её не тронула.
    expect(writtenBy(putSpy)).toMatch(/image: ''|image: ""/);
  });
});
