import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve, join } from 'node:path';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as schema from '../../db/schema.js';
import type { DbClient } from '../../db/client.js';
import { encrypt } from '../../lib/crypto.js';
import * as github from '../../lib/github-content.js';
import { saveUpload, readUpload } from '../upload-service.js';
import {
  validateCollectionValue,
  ContentValidationError,
  ImageMissingError,
  InvalidContractError,
  saveDraft,
  getDraft,
  clearDraft,
  fetchContentSchema,
  clearContentSchemaCache,
  readCollectionValue,
  clearCollectionValueCache,
  publishCollection,
  resolveUploadTarget,
  clearValidatorCache,
} from '../content-service.js';
import type { PortalClient } from '../client-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../db/migrations');
const ENCRYPTION_KEY = 'k'.repeat(32);

function createDb(): DbClient {
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  // portal_drafts.client_id has a FK to portal_clients.id (ON DELETE cascade),
  // and better-sqlite3 enforces foreign keys by default — seed the row that
  // 'client1' fixtures throughout this file refer to.
  db.insert(schema.portalClients)
    .values({
      id: 'client1',
      email: 'client@example.com',
      passwordHash: 'unused-here',
      frostdeployBaseUrl: 'http://localhost:9000',
      frostdeployProjectId: 'proj1',
      frostdeployApiKeyEncrypted: 'unused',
      githubPatEncrypted: 'unused',
      repoOwner: 'acme',
      repoName: 'demo',
      branch: 'main',
      siteUrl: 'https://demo.example.com',
    })
    .run();
  return db;
}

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

const FAQ_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    question: { type: 'string', description: 'Вопрос' },
    answer: { type: 'string', description: 'Ответ' },
  },
  required: ['id', 'question', 'answer'],
};

describe('validateCollectionValue', () => {
  it('accepts a real generated schema (draft 2020-12 with $schema key)', () => {
    // Regression: astro-starter's z.toJSONSchema stamps this $schema on every
    // itemSchema; plain draft-07 Ajv died compiling it (500 on first save).
    const generated = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        badge: { type: 'string', description: 'Надпись над заголовком (бейдж)' },
        title: { type: 'string', description: 'Главный заголовок' },
      },
      required: ['badge', 'title'],
      additionalProperties: false,
    };
    const result = validateCollectionValue(generated, 'singleton', {
      badge: 'Brand',
      title: 'Заголовок',
    });
    expect(result.ok).toBe(true);
  });

  it('accepts a valid array collection', () => {
    const result = validateCollectionValue(FAQ_ITEM_SCHEMA, 'array', [
      { id: 'q1', question: 'Как?', answer: 'Так.' },
    ]);
    expect(result.ok).toBe(true);
  });

  it('rejects an item missing a required field', () => {
    const result = validateCollectionValue(FAQ_ITEM_SCHEMA, 'array', [
      { id: 'q1', question: 'Как?' },
    ]);
    expect(result.ok).toBe(false);
  });

  it('rejects a non-array value for an array collection', () => {
    const result = validateCollectionValue(FAQ_ITEM_SCHEMA, 'array', { id: 'q1' });
    expect(result.ok).toBe(false);
  });

  it('validates a singleton value directly (not wrapped in an array)', () => {
    const ratingSchema = {
      type: 'object',
      properties: { value: { type: 'number' }, count: { type: 'number' } },
      required: ['value', 'count'],
    };
    expect(validateCollectionValue(ratingSchema, 'singleton', { value: 4.9, count: 0 }).ok).toBe(
      true,
    );
    expect(validateCollectionValue(ratingSchema, 'singleton', { value: 'nope' }).ok).toBe(false);
  });

  it('translates ajv errors to russian and binds them to field paths', () => {
    const schema = {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1 },
        rating: { type: 'number', minimum: 0, maximum: 5 },
      },
      required: ['id', 'rating'],
      additionalProperties: false,
    };
    const res = validateCollectionValue(schema, 'array', [{ id: 'r1', rating: 99 }]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors[0]!.path).toBe('/0/rating');
      expect(res.errors[0]!.message).toBe('не больше 5');
    }
  });

  // CMS-F9 (живой прогон 2026-08-30): превышение лимита списка приходило
  // клиенту как `must NOT have more than 3 items` — сырой английский ajv,
  // рядом с уже переведёнными «не больше 5» и «неверный тип». План зоны
  // требует «ни одной английской строки в интерфейсе на RU-сервере», поэтому
  // проверяем каждое ключевое слово, которое реально встречается в схемах
  // сайтов, а не только те, что перевели первыми.
  it.each([
    [
      'maxItems',
      { type: 'object', properties: { points: { type: 'array', maxItems: 3 } } },
      { points: ['а', 'б', 'в', 'г'] },
      '/points',
      'не больше 3 элементов',
    ],
    [
      'minItems',
      { type: 'object', properties: { points: { type: 'array', minItems: 2 } } },
      { points: ['а'] },
      '/points',
      'минимум 2 элемента',
    ],
    [
      'maxLength',
      { type: 'object', properties: { title: { type: 'string', maxLength: 5 } } },
      { title: 'слишком длинное' },
      '/title',
      'не больше 5 символов',
    ],
    [
      'pattern',
      { type: 'object', properties: { slug: { type: 'string', pattern: '^[a-z-]+$' } } },
      { slug: 'НЕ СЛАГ' },
      '/slug',
      'недопустимый формат',
    ],
    [
      'enum',
      { type: 'object', properties: { size: { enum: ['s', 'm', 'l'] } } },
      { size: 'xxl' },
      '/size',
      'недопустимое значение',
    ],
  ])('translates the %s keyword to russian', (_keyword, schema, value, path, message) => {
    const res = validateCollectionValue(schema as Record<string, unknown>, 'singleton', value);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors[0]!.path).toBe(path);
      expect(res.errors[0]!.message).toBe(message);
      expect(res.errors[0]!.message).not.toMatch(/[A-Za-z]{3}/);
    }
  });

  // CMS-F7 (живой прогон 2026-08-30): `maxItems` объявлен на уровне КОЛЛЕКЦИИ,
  // рядом с `itemSchema`, а не внутри него — и не проверялся никем. Клиент
  // штатно добавлял карточки сверх лимита (10 при заявленных 6) и ломал
  // вёрстку сайта: сетка «Цифры о компании» рассчитана ровно на 6.
  describe('лимит длины массива (maxItems коллекции)', () => {
    const itemSchema = {
      type: 'object',
      properties: { id: { type: 'string', minLength: 1 } },
      required: ['id'],
      additionalProperties: false,
    };
    const items = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `i${i}` }));

    it('отклоняет массив длиннее лимита, по-русски и с указанием на коллекцию', () => {
      const res = validateCollectionValue(itemSchema, 'array', items(7), false, 6);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errors).toEqual([{ path: '', message: 'не больше 6 записей' }]);
      }
    });

    it('пропускает массив ровно по лимиту', () => {
      expect(validateCollectionValue(itemSchema, 'array', items(6), false, 6).ok).toBe(true);
    });

    it('без лимита не ограничивает', () => {
      expect(validateCollectionValue(itemSchema, 'array', items(50)).ok).toBe(true);
    });

    it('лимит действует и для черновика: он про размер, а не про заполненность', () => {
      const res = validateCollectionValue(itemSchema, 'array', items(7), true, 6);
      expect(res.ok).toBe(false);
    });

    it('к singleton лимит неприменим и не мешает', () => {
      expect(validateCollectionValue(itemSchema, 'singleton', { id: 'only' }, false, 6).ok).toBe(
        true,
      );
    });
  });

  it('treats an empty string in a required field as a violation', () => {
    const schema = {
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
      additionalProperties: false,
    };
    const res = validateCollectionValue(schema, 'array', [{ title: '   ' }]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors[0]).toEqual({ path: '/0/title', message: 'обязательное поле' });
  });

  it('points a singleton validation error at the bare field path (no index prefix)', () => {
    const schema = {
      type: 'object',
      properties: { count: { type: 'number', minimum: 0 } },
      required: ['count'],
      additionalProperties: false,
    };
    const res = validateCollectionValue(schema, 'singleton', { count: -1 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors[0]).toEqual({ path: '/count', message: 'не меньше 0' });
  });

  it('does not duplicate an error for a missing required field with the post-check', () => {
    const schema = {
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
      additionalProperties: false,
    };
    const res = validateCollectionValue(schema, 'array', [{}]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors).toEqual([{ path: '/0/title', message: 'обязательное поле' }]);
    }
  });

  // Задача 8 (блог, замок): `updated` — optional дата (`format: 'date'`,
  // pattern). Отсутствующий ключ должен проходить публикацию (optional —
  // значит можно не заполнять), а `''` — НЕ должен: пустая строка не matches
  // pattern `^\d{4}-\d{2}-\d{2}$`, ajv её валит. Ради этого именно факта форма
  // обязана слать `undefined` (и тем самым омитить ключ), а не `''`, когда
  // поле даты не заполнено — см. SchemaForm.tsx (input type=date) и
  // CatalogLayout.tsx (сеттер удаляет ключ при `undefined`). Настоящий
  // Zod-паттерн даты в astro-starter длиннее (учитывает високосные годы) —
  // для серверного замка достаточно этого упрощённого.
  it('отсутствующая optional-дата проходит публикацию, пустая строка — нет (форма обязана омитить ключ)', () => {
    const blogItemSchema = {
      type: 'object',
      properties: {
        title: { type: 'string', maxLength: 200 },
        updated: { type: 'string', format: 'date', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
      },
      required: ['title'],
      additionalProperties: false,
    };
    expect(validateCollectionValue(blogItemSchema, 'array', [{ title: 'Пост' }]).ok).toBe(true);
    const res = validateCollectionValue(blogItemSchema, 'array', [{ title: 'Пост', updated: '' }]);
    expect(res.ok).toBe(false);
  });

  // M1 (deep-hunt) — ReDoS: itemSchema comes from content.schema.json, a
  // file inside the CLIENT's own repository (attacker-influenced input, same
  // trust level as any other repo content) — a catastrophically backtracking
  // `pattern` becomes a live RegExp the moment ajv.compile builds a
  // validator from it, and running THAT against attacker-chosen string data
  // could hang the whole process's single event loop, not just this one
  // client's request.
  describe('ReDoS guard on schema `pattern` (M1)', () => {
    // Classic catastrophic-backtracking pattern — verified against the
    // `safe-regex` library directly: flagged unsafe.
    const UNSAFE_PATTERN = '^(a+)+$';

    it('throws InvalidContractError for an unsafe top-level property pattern, before any ajv.compile', () => {
      const schema = {
        type: 'object',
        properties: { id: { type: 'string', pattern: UNSAFE_PATTERN } },
      };
      expect(() => validateCollectionValue(schema, 'singleton', { id: 'x' })).toThrow(
        InvalidContractError,
      );
      expect(() => validateCollectionValue(schema, 'singleton', { id: 'x' })).toThrow(
        'Небезопасный шаблон в контракте',
      );
    });

    it('finds an unsafe pattern nested in a sub-object, and inside array items', () => {
      const nested = {
        type: 'object',
        properties: {
          cta: {
            type: 'object',
            properties: { label: { type: 'string', pattern: UNSAFE_PATTERN } },
          },
        },
      };
      expect(() => validateCollectionValue(nested, 'singleton', {})).toThrow(InvalidContractError);

      const arrayItems = {
        type: 'object',
        properties: {
          tags: { type: 'array', items: { type: 'string', pattern: UNSAFE_PATTERN } },
        },
      };
      expect(() => validateCollectionValue(arrayItems, 'singleton', {})).toThrow(
        InvalidContractError,
      );
    });

    // I1 (re-review): ajv.compile reaches a `pattern` (or a compiled
    // `patternProperties` KEY) through EVERY applicator keyword, not just
    // properties/items/anyOf. Each of these hid the catastrophic pattern
    // behind a keyword the old walk skipped — all must still be rejected.
    it('rejects an unsafe pattern hidden under `additionalProperties`', () => {
      const schema = {
        type: 'object',
        additionalProperties: { type: 'string', pattern: UNSAFE_PATTERN },
      };
      expect(() => validateCollectionValue(schema, 'singleton', {})).toThrow(InvalidContractError);
    });

    it('rejects an unsafe `patternProperties` KEY (the property-name regex ajv compiles)', () => {
      const schema = {
        type: 'object',
        patternProperties: { [UNSAFE_PATTERN]: { type: 'string' } },
      };
      expect(() => validateCollectionValue(schema, 'singleton', {})).toThrow(InvalidContractError);
    });

    it('rejects an unsafe pattern inside `prefixItems`', () => {
      const schema = {
        type: 'object',
        properties: {
          pair: { type: 'array', prefixItems: [{ type: 'string', pattern: UNSAFE_PATTERN }] },
        },
      };
      expect(() => validateCollectionValue(schema, 'singleton', {})).toThrow(InvalidContractError);
    });

    it('rejects an unsafe pattern reachable only through a `$ref` into `$defs`', () => {
      const schema = {
        type: 'object',
        properties: { id: { $ref: '#/$defs/Slug' } },
        $defs: { Slug: { type: 'string', pattern: UNSAFE_PATTERN } },
      };
      expect(() => validateCollectionValue(schema, 'singleton', {})).toThrow(InvalidContractError);
    });

    it('a schema with no pattern at all, or only SAFE ones (e.g. the real slug pattern), validates normally', () => {
      const noPattern = {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
      };
      expect(validateCollectionValue(noPattern, 'singleton', { title: 'ok' }).ok).toBe(true);

      const safePattern = {
        type: 'object',
        properties: { id: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' } },
      };
      expect(validateCollectionValue(safePattern, 'singleton', { id: 'furnitura' }).ok).toBe(true);
      // Still a REAL pattern check, not a no-op — a value that fails it
      // still reports the ordinary ajv validation error, not a thrown
      // InvalidContractError.
      const res = validateCollectionValue(safePattern, 'singleton', { id: 'NOT VALID!' });
      expect(res.ok).toBe(false);
    });
  });
});

describe('draft save/get/clear', () => {
  let db: DbClient;
  beforeEach(() => {
    db = createDb();
  });

  it('round-trips a draft value', () => {
    saveDraft(db, 'client1', 'faq', [{ id: 'q1', question: 'Q', answer: 'A' }]);
    expect(getDraft(db, 'client1', 'faq')).toEqual([{ id: 'q1', question: 'Q', answer: 'A' }]);
  });

  it('overwrites an existing draft for the same collection', () => {
    saveDraft(db, 'client1', 'faq', [{ id: 'q1', question: 'Q', answer: 'A' }]);
    saveDraft(db, 'client1', 'faq', [{ id: 'q1', question: 'Q2', answer: 'A2' }]);
    expect(getDraft(db, 'client1', 'faq')).toEqual([{ id: 'q1', question: 'Q2', answer: 'A2' }]);
  });

  it('returns null when there is no draft', () => {
    expect(getDraft(db, 'client1', 'faq')).toBeNull();
  });

  it('clearDraft removes it', () => {
    saveDraft(db, 'client1', 'faq', [{ id: 'q1' }]);
    clearDraft(db, 'client1', 'faq');
    expect(getDraft(db, 'client1', 'faq')).toBeNull();
  });
});

// CMS-F5 (2026-08-17): content.schema.json тянулся из GitHub на КАЖДЫЙ
// API-запрос (~20 вызовов на один вход в редактор — главная причина
// «очень долго грузится»). Кэш per-client, TTL 60 с, single-flight,
// structuredClone на выдаче (схема уходит и в ajv, и в JSON-ответ).
describe('fetchContentSchema — кэш схемы', () => {
  const SCHEMA_JSON = JSON.stringify({ version: 1, collections: {} });

  beforeEach(() => {
    vi.restoreAllMocks();
    clearContentSchemaCache();
    clearCollectionValueCache();
  });

  it('повторный вызов в пределах TTL не ходит в GitHub', async () => {
    const spy = vi
      .spyOn(github, 'getFileContents')
      .mockResolvedValue({ content: SCHEMA_JSON, sha: 's' });

    await fetchContentSchema(fakeClient(), ENCRYPTION_KEY);
    await fetchContentSchema(fakeClient(), ENCRYPTION_KEY);

    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('после TTL схема перечитывается', async () => {
    const spy = vi
      .spyOn(github, 'getFileContents')
      .mockResolvedValue({ content: SCHEMA_JSON, sha: 's' });

    await fetchContentSchema(fakeClient(), ENCRYPTION_KEY, 1_000_000);
    await fetchContentSchema(fakeClient(), ENCRYPTION_KEY, 1_000_000 + 61_000);

    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('параллельные вызовы делят один GitHub-запрос (single-flight)', async () => {
    let release!: (v: { content: string; sha: string }) => void;
    const spy = vi.spyOn(github, 'getFileContents').mockImplementation(
      () =>
        new Promise((r) => {
          release = r;
        }),
    );

    const both = Promise.all([
      fetchContentSchema(fakeClient(), ENCRYPTION_KEY),
      fetchContentSchema(fakeClient(), ENCRYPTION_KEY),
    ]);
    release({ content: SCHEMA_JSON, sha: 's' });
    await both;

    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('мутация возвращённого документа не отравляет кэш', async () => {
    vi.spyOn(github, 'getFileContents').mockResolvedValue({ content: SCHEMA_JSON, sha: 's' });

    const first = await fetchContentSchema(fakeClient(), ENCRYPTION_KEY);
    (first.collections as Record<string, unknown>)['hacked'] = { kind: 'array' };

    const second = await fetchContentSchema(fakeClient(), ENCRYPTION_KEY);
    expect(second.collections['hacked']).toBeUndefined();
  });

  it('ошибка НЕ кэшируется — следующий вызов повторяет запрос', async () => {
    const spy = vi
      .spyOn(github, 'getFileContents')
      .mockRejectedValueOnce(new Error('GitHub 404'))
      .mockResolvedValueOnce({ content: SCHEMA_JSON, sha: 's' });

    await expect(fetchContentSchema(fakeClient(), ENCRYPTION_KEY)).rejects.toThrow('GitHub 404');
    await expect(fetchContentSchema(fakeClient(), ENCRYPTION_KEY)).resolves.toBeTruthy();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('ключ кэша учитывает contentRoot — репровижн не получает чужую схему', async () => {
    const spy = vi
      .spyOn(github, 'getFileContents')
      .mockResolvedValue({ content: SCHEMA_JSON, sha: 's' });

    await fetchContentSchema(fakeClient(), ENCRYPTION_KEY);
    await fetchContentSchema(fakeClient({ contentRoot: 'website' }), ENCRYPTION_KEY);

    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenLastCalledWith(
      'acme',
      'demo',
      'website/content.schema.json',
      'main',
      'ghp_pat',
    );
  });
});

describe('fetchContentSchema and publishCollection', () => {
  let db: DbClient;

  beforeEach(() => {
    db = createDb();
    vi.restoreAllMocks();
    clearContentSchemaCache();
    clearCollectionValueCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const SCHEMA_DOC = {
    version: 1,
    collections: {
      faq: { kind: 'array', filePath: 'src/content/home/faq.json', itemSchema: FAQ_ITEM_SCHEMA },
    },
  };

  it('fetchContentSchema reads and parses content.schema.json from GitHub', async () => {
    vi.spyOn(github, 'getFileContents').mockResolvedValue({
      content: JSON.stringify(SCHEMA_DOC),
      sha: 'schema-sha',
    });

    const doc = await fetchContentSchema(fakeClient(), ENCRYPTION_KEY);
    expect(doc.collections['faq']!.filePath).toBe('src/content/home/faq.json');
  });

  // CMS-F1 (Les-Mubles, 2026-08-17): сайт живёт в подкаталоге монорепы
  // (`frostdeploy.json` → rootDir web-сервиса). Все пути content.schema.json
  // — site-root-относительные, поэтому contentRoot клиента ОБЯЗАН добавляться
  // на границе каждого GitHub-вызова; без него портал искал схему в корне
  // репо и получал 404 на первом же экране редактора.
  it('fetchContentSchema префиксует путь схемы contentRoot клиента (монорепо)', async () => {
    const getSpy = vi.spyOn(github, 'getFileContents').mockResolvedValue({
      content: JSON.stringify(SCHEMA_DOC),
      sha: 'schema-sha',
    });

    await fetchContentSchema(fakeClient({ contentRoot: 'website' }), ENCRYPTION_KEY);

    expect(getSpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'website/content.schema.json',
      'main',
      'ghp_pat',
    );
  });

  it('publishCollection префиксует contentRoot и чтение sha, и запись JSON', async () => {
    const getSpy = vi
      .spyOn(github, 'getFileContents')
      .mockResolvedValueOnce({ content: JSON.stringify(SCHEMA_DOC), sha: 'schema-sha' })
      .mockResolvedValueOnce({ content: '[]', sha: 'faq-file-sha' });
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    saveDraft(db, 'client1', 'faq', [{ id: 'q1', question: 'Как?', answer: 'Так.' }]);

    await publishCollection(db, fakeClient({ contentRoot: 'website' }), 'faq', ENCRYPTION_KEY);

    expect(getSpy).toHaveBeenLastCalledWith(
      'acme',
      'demo',
      'website/src/content/home/faq.json',
      'main',
      'ghp_pat',
    );
    expect(putSpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'website/src/content/home/faq.json',
      'main',
      'ghp_pat',
      expect.any(String),
      'faq-file-sha',
      expect.any(String),
    );
  });

  it('publishCollection rejects when there is no draft', async () => {
    vi.spyOn(github, 'getFileContents').mockResolvedValue({
      content: JSON.stringify(SCHEMA_DOC),
      sha: 'schema-sha',
    });

    await expect(publishCollection(db, fakeClient(), 'faq', ENCRYPTION_KEY)).rejects.toThrow(
      'Нет несохранённых изменений',
    );
  });

  it('publishCollection validates, writes to GitHub, and clears the draft', async () => {
    vi.spyOn(github, 'getFileContents')
      .mockResolvedValueOnce({ content: JSON.stringify(SCHEMA_DOC), sha: 'schema-sha' }) // content.schema.json
      .mockResolvedValueOnce({ content: '[]', sha: 'faq-file-sha' }); // faq.json (for the current sha)
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    saveDraft(db, 'client1', 'faq', [{ id: 'q1', question: 'Как?', answer: 'Так.' }]);

    const result = await publishCollection(db, fakeClient(), 'faq', ENCRYPTION_KEY);

    expect(result.value).toEqual([{ id: 'q1', question: 'Как?', answer: 'Так.' }]);
    expect(putSpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'src/content/home/faq.json',
      'main',
      'ghp_pat',
      expect.stringContaining('"question": "Как?"'),
      'faq-file-sha',
      expect.any(String),
    );
    expect(getDraft(db, 'client1', 'faq')).toBeNull();
  });

  // AUDIT finding: `schemaDoc.collections[name]` with a URL-controlled name
  // resolves inherited Object.prototype junk (e.g. "constructor") past the
  // `!collection` guard — publishCollection must reject it cleanly.
  it('publishCollection throws "Неизвестная коллекция" for a prototype-chain name', async () => {
    vi.spyOn(github, 'getFileContents').mockResolvedValue({
      content: JSON.stringify(SCHEMA_DOC),
      sha: 'schema-sha',
    });

    await expect(
      publishCollection(db, fakeClient(), 'constructor', ENCRYPTION_KEY),
    ).rejects.toThrow('Неизвестная коллекция');
  });

  it('publishCollection rejects an invalid draft without calling GitHub write', async () => {
    vi.spyOn(github, 'getFileContents').mockResolvedValue({
      content: JSON.stringify(SCHEMA_DOC),
      sha: 'schema-sha',
    });
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    saveDraft(db, 'client1', 'faq', [{ id: 'q1', question: 'Как?' }]); // missing "answer"

    await expect(publishCollection(db, fakeClient(), 'faq', ENCRYPTION_KEY)).rejects.toThrow(
      'Исправьте 1 поле',
    );
    expect(putSpy).not.toHaveBeenCalled();
  });

  it('publishCollection throws a ContentValidationError carrying the field-bound errors', async () => {
    vi.spyOn(github, 'getFileContents').mockResolvedValue({
      content: JSON.stringify(SCHEMA_DOC),
      sha: 'schema-sha',
    });

    saveDraft(db, 'client1', 'faq', [{ id: 'q1', question: 'Как?' }]); // missing "answer"

    try {
      await publishCollection(db, fakeClient(), 'faq', ENCRYPTION_KEY);
      expect.unreachable('expected publishCollection to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ContentValidationError);
      expect((err as ContentValidationError).fields).toEqual([
        { path: '/0/answer', message: 'обязательное поле' },
      ]);
    }
  });
});

// M2 (deep-hunt): astro-starter's own build enforces three invariants over
// the `categories` collection (no duplicate id, every `parent` resolves, no
// nesting past two levels) via `assertCategoryDepth` — the portal never
// checked any of this before publishing, so a client who broke one of these
// rules found out only from an astro build failure they never see. Ported
// here (`categoryTreeErrors`, exercised through `publishCollection`) so it
// surfaces as the SAME `{ code: 'VALIDATION', fields }` shape any other
// publish failure does.
describe('publishCollection — category tree invariants (M2)', () => {
  let db: DbClient;

  const CATEGORY_ITEM_SCHEMA = {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      parent: { type: 'string' },
    },
    required: ['id', 'name'],
  };

  const CATEGORIES_SCHEMA_DOC = {
    version: 1,
    collections: {
      categories: {
        kind: 'array',
        filePath: 'src/content/catalog/categories.json',
        itemSchema: CATEGORY_ITEM_SCHEMA,
      },
    },
  };

  beforeEach(() => {
    db = createDb();
    vi.restoreAllMocks();
    clearContentSchemaCache();
    clearCollectionValueCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mockSchema() {
    vi.spyOn(github, 'getFileContents').mockResolvedValue({
      content: JSON.stringify(CATEGORIES_SCHEMA_DOC),
      sha: 'schema-sha',
    });
  }

  it('accepts a valid two-level tree — no tree errors, only whatever ajv itself would report', async () => {
    mockSchema();
    vi.spyOn(github, 'getFileContents')
      .mockResolvedValueOnce({ content: JSON.stringify(CATEGORIES_SCHEMA_DOC), sha: 'schema-sha' })
      .mockResolvedValueOnce({ content: '[]', sha: 'cat-file-sha' });
    vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    saveDraft(db, 'client1', 'categories', [
      { id: 'mebel', name: 'Мебель' },
      { id: 'divany', name: 'Диваны', parent: 'mebel' },
    ]);

    await expect(
      publishCollection(db, fakeClient(), 'categories', ENCRYPTION_KEY),
    ).resolves.toBeDefined();
  });

  it('rejects duplicate ids, naming every occurrence', async () => {
    mockSchema();
    saveDraft(db, 'client1', 'categories', [
      { id: 'mebel', name: 'Мебель раз' },
      { id: 'mebel', name: 'Мебель два' },
    ]);

    try {
      await publishCollection(db, fakeClient(), 'categories', ENCRYPTION_KEY);
      expect.unreachable('expected publishCollection to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ContentValidationError);
      const fields = (err as ContentValidationError).fields;
      expect(fields).toHaveLength(2);
      expect(fields.map((f) => f.path).sort()).toEqual(['/0/id', '/1/id']);
      expect(fields[0]!.message).toContain('mebel');
      expect(fields[0]!.message).toContain('уникальным');
    }
  });

  it('rejects a category that is its own parent, with a distinct self-reference message', async () => {
    mockSchema();
    saveDraft(db, 'client1', 'categories', [{ id: 'mebel', name: 'Мебель', parent: 'mebel' }]);

    try {
      await publishCollection(db, fakeClient(), 'categories', ENCRYPTION_KEY);
      expect.unreachable('expected publishCollection to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ContentValidationError);
      const fields = (err as ContentValidationError).fields;
      expect(fields).toEqual([
        {
          path: '/0/parent',
          message: expect.stringContaining('не может быть родителем самой себе'),
        },
      ]);
    }
  });

  it('rejects a parent that does not reference any existing category', async () => {
    mockSchema();
    saveDraft(db, 'client1', 'categories', [
      { id: 'divany', name: 'Диваны', parent: 'does-not-exist' },
    ]);

    try {
      await publishCollection(db, fakeClient(), 'categories', ENCRYPTION_KEY);
      expect.unreachable('expected publishCollection to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ContentValidationError);
      const fields = (err as ContentValidationError).fields;
      expect(fields).toEqual([
        { path: '/0/parent', message: expect.stringContaining('не найдена') },
      ]);
    }
  });

  it('rejects a tree deeper than 2 levels, distinct from the self-reference/missing-parent messages', async () => {
    mockSchema();
    saveDraft(db, 'client1', 'categories', [
      { id: 'mebel', name: 'Мебель' },
      { id: 'divany', name: 'Диваны', parent: 'mebel' },
      { id: 'uglovye', name: 'Угловые', parent: 'divany' }, // 3rd level
    ]);

    try {
      await publishCollection(db, fakeClient(), 'categories', ENCRYPTION_KEY);
      expect.unreachable('expected publishCollection to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ContentValidationError);
      const fields = (err as ContentValidationError).fields;
      expect(fields).toEqual([
        {
          path: '/2/parent',
          message: expect.stringContaining('глубина дерева категорий'),
        },
      ]);
    }
  });

  it('does not run the tree check for a differently-named collection, even one shaped like categories', async () => {
    const otherSchemaDoc = {
      version: 1,
      collections: {
        // Same item shape as categories, but NOT named "categories" — the
        // duplicate-id/self-parent rules must not apply to it.
        related: {
          kind: 'array',
          filePath: 'src/content/home/related.json',
          itemSchema: CATEGORY_ITEM_SCHEMA,
        },
      },
    };
    vi.spyOn(github, 'getFileContents')
      .mockResolvedValueOnce({ content: JSON.stringify(otherSchemaDoc), sha: 'schema-sha' })
      .mockResolvedValueOnce({ content: '[]', sha: 'related-file-sha' });
    vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    // A self-referencing parent — would fail the categories tree check, but
    // this collection isn't named "categories".
    saveDraft(db, 'client1', 'related', [{ id: 'x', name: 'X', parent: 'x' }]);

    await expect(
      publishCollection(db, fakeClient(), 'related', ENCRYPTION_KEY),
    ).resolves.toBeDefined();
  });
});

describe('publishCollection — image uploads', () => {
  let db: DbClient;
  let uploadsDir: string;

  const SHOWCASE_ITEM_SCHEMA = {
    type: 'object',
    properties: {
      id: { type: 'string' },
      // `format: 'image'` mirrors what astro-starter's generator now emits
      // for path fields (z.string().meta({ format: 'image' })) — exercises
      // the ajv.addFormat('image', true) registration in content-service.ts;
      // without it, compiling this schema throws "unknown format".
      image: { type: 'string', format: 'image' },
      thumb: { type: 'string', format: 'image' },
    },
    required: ['id', 'image'],
  };

  const SCHEMA_DOC_SHOWCASE = {
    version: 1,
    collections: {
      showcase: {
        kind: 'array',
        filePath: 'src/content/home/showcase.json',
        itemSchema: SHOWCASE_ITEM_SCHEMA,
      },
    },
  };

  beforeEach(() => {
    db = createDb();
    vi.restoreAllMocks();
    clearContentSchemaCache();
    clearCollectionValueCache();
    uploadsDir = mkdtempSync(join(tmpdir(), 'fd-uploads-content-svc-'));
    process.env['PORTAL_UPLOADS_DIR'] = uploadsDir;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env['PORTAL_UPLOADS_DIR'];
    rmSync(uploadsDir, { recursive: true, force: true });
  });

  it('commits the image before the JSON, rewrites the value, and deletes the upload on success', async () => {
    const tempPath = saveUpload('client1', 'hero.png', Buffer.from('png-bytes'));
    const name = tempPath.replace('fd-upload://', '');

    vi.spyOn(github, 'getFileContents')
      .mockResolvedValueOnce({ content: JSON.stringify(SCHEMA_DOC_SHOWCASE), sha: 'schema-sha' }) // content.schema.json
      .mockResolvedValueOnce({ content: '[]', sha: 'showcase-file-sha' }); // showcase.json (current sha)
    const putBinarySpy = vi.spyOn(github, 'putBinaryFileContents').mockResolvedValue(undefined);
    const putJsonSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    saveDraft(db, 'client1', 'showcase', [{ id: 's1', image: tempPath }]);

    const result = await publishCollection(db, fakeClient(), 'showcase', ENCRYPTION_KEY);

    expect(putBinarySpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      `public/images/cms/${name}`,
      'main',
      'ghp_pat',
      Buffer.from('png-bytes'),
      undefined,
      'content: add image via CMS portal',
    );
    expect(putJsonSpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'src/content/home/showcase.json',
      'main',
      'ghp_pat',
      expect.stringContaining(`/images/cms/${name}`),
      'showcase-file-sha',
      expect.any(String),
    );

    // Image PUT happens strictly before the JSON PUT.
    expect(putBinarySpy.mock.invocationCallOrder[0]!).toBeLessThan(
      putJsonSpy.mock.invocationCallOrder[0]!,
    );

    expect(result.value).toEqual([{ id: 's1', image: `/images/cms/${name}` }]);
    expect(getDraft(db, 'client1', 'showcase')).toBeNull();

    // Uploaded file was removed after the successful publish.
    expect(readUpload('client1', name)).toBeNull();
    expect(readdirSync(join(uploadsDir, 'client1'))).not.toContain(name);
  });

  it('коммитит картинку в папку из контракта и пишет ключ реестра в JSON', async () => {
    const tempPath = saveUpload('client1', 'hero.png', Buffer.from('png-bytes'));
    const name = tempPath.replace('fd-upload://', '');
    const schemaWithUploads = {
      ...SCHEMA_DOC_SHOWCASE,
      uploads: { dir: 'src/assets/cms', valuePrefix: 'cms/' },
    };

    vi.spyOn(github, 'getFileContents')
      .mockResolvedValueOnce({ content: JSON.stringify(schemaWithUploads), sha: 'schema-sha' })
      .mockResolvedValueOnce({ content: '[]', sha: 'showcase-file-sha' });
    const putBinarySpy = vi.spyOn(github, 'putBinaryFileContents').mockResolvedValue(undefined);
    const putJsonSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    saveDraft(db, 'client1', 'showcase', [{ id: 's1', image: tempPath }]);

    const result = await publishCollection(db, fakeClient(), 'showcase', ENCRYPTION_KEY);

    expect(putBinarySpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      `src/assets/cms/${name}`,
      'main',
      'ghp_pat',
      Buffer.from('png-bytes'),
      undefined,
      'content: add image via CMS portal',
    );
    expect(putJsonSpy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'src/content/home/showcase.json',
      'main',
      'ghp_pat',
      expect.stringContaining(`cms/${name}`),
      'showcase-file-sha',
      expect.any(String),
    );
    expect(result.value).toEqual([{ id: 's1', image: `cms/${name}` }]);
  });

  it('commits one file exactly once even when the same upload is referenced from two fields', async () => {
    const tempPath = saveUpload('client1', 'hero.png', Buffer.from('png-bytes'));

    vi.spyOn(github, 'getFileContents')
      .mockResolvedValueOnce({ content: JSON.stringify(SCHEMA_DOC_SHOWCASE), sha: 'schema-sha' })
      .mockResolvedValueOnce({ content: '[]', sha: 'showcase-file-sha' });
    const putBinarySpy = vi.spyOn(github, 'putBinaryFileContents').mockResolvedValue(undefined);
    vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    saveDraft(db, 'client1', 'showcase', [{ id: 's1', image: tempPath, thumb: tempPath }]);

    await publishCollection(db, fakeClient(), 'showcase', ENCRYPTION_KEY);

    expect(putBinarySpy).toHaveBeenCalledTimes(1);
  });

  it('retries once with the fetched sha after a GithubConflictError, then publishes successfully', async () => {
    const tempPath = saveUpload('client1', 'hero.png', Buffer.from('png-bytes'));
    const name = tempPath.replace('fd-upload://', '');
    const imagePath = `public/images/cms/${name}`;

    const getFileSpy = vi
      .spyOn(github, 'getFileContents')
      .mockResolvedValueOnce({ content: JSON.stringify(SCHEMA_DOC_SHOWCASE), sha: 'schema-sha' }) // content.schema.json
      .mockResolvedValueOnce({ content: '', sha: 'image-current-sha' }) // image sha fetch, after the conflict below
      .mockResolvedValueOnce({ content: '[]', sha: 'showcase-file-sha' }); // showcase.json (current sha)

    const putBinarySpy = vi
      .spyOn(github, 'putBinaryFileContents')
      .mockRejectedValueOnce(new github.GithubConflictError('conflict'))
      .mockResolvedValueOnce(undefined);
    const putJsonSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    saveDraft(db, 'client1', 'showcase', [{ id: 's1', image: tempPath }]);

    const result = await publishCollection(db, fakeClient(), 'showcase', ENCRYPTION_KEY);

    // Exactly one retry — not a retry loop.
    expect(putBinarySpy).toHaveBeenCalledTimes(2);
    // First attempt: no sha (optimistic create).
    expect(putBinarySpy).toHaveBeenNthCalledWith(
      1,
      'acme',
      'demo',
      imagePath,
      'main',
      'ghp_pat',
      Buffer.from('png-bytes'),
      undefined,
      'content: add image via CMS portal',
    );
    // Second attempt: the sha fetched via getFileContents(imagePath) after
    // the conflict, exactly once.
    expect(putBinarySpy).toHaveBeenNthCalledWith(
      2,
      'acme',
      'demo',
      imagePath,
      'main',
      'ghp_pat',
      Buffer.from('png-bytes'),
      'image-current-sha',
      'content: add image via CMS portal',
    );

    // schema.json + image-sha-after-conflict + showcase.json — no extra
    // retries beyond the one the conflict required.
    expect(getFileSpy).toHaveBeenCalledTimes(3);
    expect(getFileSpy).toHaveBeenNthCalledWith(2, 'acme', 'demo', imagePath, 'main', 'ghp_pat');
    expect(putJsonSpy).toHaveBeenCalledTimes(1);
    expect(result.value).toEqual([{ id: 's1', image: `/images/cms/${name}` }]);
    expect(getDraft(db, 'client1', 'showcase')).toBeNull();
  });

  it('rejects publish with no PUT calls at all when a referenced upload is missing', async () => {
    // Well-formed fd-upload:// name, but never actually saved (simulates a
    // portal restart / GC sweep between save-draft and publish).
    const missingTempPath = 'fd-upload://11111111-1111-1111-1111-111111111111.png';

    vi.spyOn(github, 'getFileContents').mockResolvedValue({
      content: JSON.stringify(SCHEMA_DOC_SHOWCASE),
      sha: 'schema-sha',
    });
    const putBinarySpy = vi.spyOn(github, 'putBinaryFileContents').mockResolvedValue(undefined);
    const putJsonSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    saveDraft(db, 'client1', 'showcase', [{ id: 's1', image: missingTempPath }]);

    await expect(publishCollection(db, fakeClient(), 'showcase', ENCRYPTION_KEY)).rejects.toThrow(
      ImageMissingError,
    );
    await expect(publishCollection(db, fakeClient(), 'showcase', ENCRYPTION_KEY)).rejects.toThrow(
      'Изображение не найдено',
    );

    expect(putBinarySpy).not.toHaveBeenCalled();
    expect(putJsonSpy).not.toHaveBeenCalled();
    // Draft survives — nothing was published.
    expect(getDraft(db, 'client1', 'showcase')).not.toBeNull();
  });
});

describe('resolveUploadTarget', () => {
  it('падает на прежние public/images/cms для сайта без uploads в контракте', () => {
    expect(resolveUploadTarget({})).toEqual({
      dir: 'public/images/cms',
      valuePrefix: '/images/cms/',
    });
  });

  it('берёт папку и префикс из контракта', () => {
    expect(
      resolveUploadTarget({ uploads: { dir: 'src/assets/cms', valuePrefix: 'cms/' } }),
    ).toEqual({ dir: 'src/assets/cms', valuePrefix: 'cms/' });
  });

  // CMS-F2 (2026-08-17): ОБА стартера — astro-starter и Les-Mubles — с
  // переезда картинок в src/assets генерируют { dir: 'src/assets',
  // valuePrefix: '' }: ключ реестра считается от src/assets, значение поля —
  // голое имя файла. Портал этот контракт молча отвергал (пустой префикс) и
  // откатывался на public/images/cms — картинки уезжали мимо сайта. Инвариант
  // preview-эндпоинта соблюдён и здесь: он читает `src/assets/<value>`, а
  // value = '' + имя, то есть ровно `${dir}/<имя>`.
  it('принимает контракт стартера: dir=src/assets с пустым valuePrefix', () => {
    expect(resolveUploadTarget({ uploads: { dir: 'src/assets', valuePrefix: '' } })).toEqual({
      dir: 'src/assets',
      valuePrefix: '',
    });
  });

  it('пустой valuePrefix согласован ТОЛЬКО с dir=src/assets — иначе дефолт', () => {
    const DEFAULT = { dir: 'public/images/cms', valuePrefix: '/images/cms/' };
    expect(resolveUploadTarget({ uploads: { dir: 'src/assets/cms', valuePrefix: '' } })).toEqual(
      DEFAULT,
    );
    expect(resolveUploadTarget({ uploads: { dir: 'src/assets/', valuePrefix: '' } })).toEqual({
      dir: 'src/assets',
      valuePrefix: '',
    });
  });

  it('игнорирует мусор в контракте вместо того, чтобы коммитить в неизвестное место', () => {
    const DEFAULT = { dir: 'public/images/cms', valuePrefix: '/images/cms/' };
    expect(resolveUploadTarget({ uploads: { dir: '', valuePrefix: 'cms/' } })).toEqual(DEFAULT);
    expect(resolveUploadTarget({ uploads: { dir: '   ', valuePrefix: 'cms/' } })).toEqual(DEFAULT);
    expect(resolveUploadTarget({ uploads: { dir: '../../etc', valuePrefix: 'cms/' } })).toEqual(
      DEFAULT,
    );
    expect(resolveUploadTarget({ uploads: { dir: '/abs/path', valuePrefix: 'cms/' } })).toEqual(
      DEFAULT,
    );
  });

  it('падает на дефолт, если dir и valuePrefix не согласованы — иначе миниатюры молча получают 404', () => {
    const DEFAULT = { dir: 'public/images/cms', valuePrefix: '/images/cms/' };
    // The preview endpoint always reads `src/assets/<value>` — a contract
    // declaring a `dir` that disagrees with `valuePrefix` would still publish
    // and render fine, but every thumbnail for it would silently 404 against
    // the wrong path. Falling back to DEFAULT_UPLOADS keeps that failure mode
    // from ever reaching a client.
    expect(
      resolveUploadTarget({ uploads: { dir: 'src/images/cms', valuePrefix: 'cms/' } }),
    ).toEqual(DEFAULT);
    expect(
      resolveUploadTarget({ uploads: { dir: 'src/assets/other', valuePrefix: 'cms/' } }),
    ).toEqual(DEFAULT);
  });

  // AUDIT: «%2e%2e обходит anti-traversal guard — ищет только литеральные `..`,
  // а URL-парсер их сворачивает» → коммит вне src/assets. `dir` comes out of a
  // file in the CLIENT's repository, so it is attacker-influenced input.
  it('не даёт percent-encoded traversal выйти из src/assets', () => {
    const DEFAULT = { dir: 'public/images/cms', valuePrefix: '/images/cms/' };
    for (const dir of [
      'src/assets/%2e%2e/%2e%2e/.github/workflows',
      'src/assets/%2E%2E/secrets',
      'src/assets/%2e%2e',
      // Double-encoded: after one decode a `%` survives, which is rejected
      // outright rather than being decoded again.
      'src/assets/%252e%252e/x',
      // A malformed escape must not throw either.
      'src/assets/%zz',
      'src/assets/%',
    ]) {
      expect(resolveUploadTarget({ uploads: { dir, valuePrefix: 'cms/' } }), dir).toEqual(DEFAULT);
    }
  });

  it('reject-by-allowlist: любой путь вне src/assets/… уходит на дефолт', () => {
    const DEFAULT = { dir: 'public/images/cms', valuePrefix: '/images/cms/' };
    for (const dir of [
      'src/assets', // the root itself, with no sub-path
      'src/assetsevil/cms', // prefix-looks-right but is a different directory
      'srcx/assets/cms',
      'src/assets/cms\\..\\etc',
      'src/assets/cms\u0000',
      'src/assets//cms',
      'https://evil.example.com/x',
    ]) {
      expect(resolveUploadTarget({ uploads: { dir, valuePrefix: 'cms/' } }), dir).toEqual(DEFAULT);
    }
  });

  it('всё ещё принимает нормальные вложенные пути', () => {
    expect(
      resolveUploadTarget({ uploads: { dir: 'src/assets/cms/2026', valuePrefix: 'cms/2026/' } }),
    ).toEqual({ dir: 'src/assets/cms/2026', valuePrefix: 'cms/2026/' });
    expect(
      resolveUploadTarget({ uploads: { dir: 'src/assets/cms.v2', valuePrefix: 'cms.v2/' } }),
    ).toEqual({ dir: 'src/assets/cms.v2', valuePrefix: 'cms.v2/' });
  });
});

// Defence in depth for audit H-4: FAQ text reaches `JsonLd.astro`'s `set:html`
// via JSON.stringify, which escapes neither `<` nor `/`, so `</script><script>…`
// leaves the JSON-LD block byte-for-byte and runs on the client's PUBLIC site.
// The template fix lands in astro-starter — but only in NEW builds, so for every
// already-deployed site this reject is the only layer that can refuse the payload.
describe('validateCollectionValue — markup reject', () => {
  const SCHEMA = {
    type: 'object',
    properties: {
      id: { type: 'string' },
      question: { type: 'string' },
      answer: { type: 'string' },
      nested: { type: 'object' },
    },
    required: ['id'],
  };

  it('rejects `</` in a string field, pointing at the field', () => {
    const res = validateCollectionValue(SCHEMA, 'array', [
      { id: 'q1', question: 'Как?', answer: '</script><script>alert(1)</script>' },
    ]);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors).toContainEqual({
      path: '/0/answer',
      message: 'Недопустимая последовательность «</» — уберите разметку из текста',
    });
  });

  it('finds it at any depth, in objects and arrays alike', () => {
    const res = validateCollectionValue(SCHEMA, 'singleton', {
      id: 'x',
      nested: { list: ['fine', { deep: '</style>' }] },
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors.map((e) => e.path)).toContain('/nested/list/1/deep');
  });

  it('allows a bare `<` — legitimate prose («цена < 1000 ₽») must keep working', () => {
    expect(
      validateCollectionValue(SCHEMA, 'array', [
        { id: 'q1', answer: 'цена < 1000 ₽, скидка > 10%' },
      ]).ok,
    ).toBe(true);
  });
});

// Ускорение портала, пакет 1 (2026-08-19): значения коллекций читались из
// GitHub на КАЖДЫЙ заход в редактор (~19 файлов). Кэш 60 с per client+файл,
// сброс — на публикации этой коллекции. Инвариант: sha при публикации
// по-прежнему читается ЖИВЬЁМ (карта portal.md, инвариант 10).
describe('readCollectionValue — кэш значений коллекций', () => {
  const FILE = 'src/content/home/faq.json';
  const BODY = '[{"id":"q1"}]';

  beforeEach(() => {
    vi.restoreAllMocks();
    clearContentSchemaCache();
    clearCollectionValueCache();
    clearCollectionValueCache();
  });

  it('второй заход в пределах TTL не ходит в GitHub', async () => {
    const spy = vi.spyOn(github, 'getFileContents').mockResolvedValue({ content: BODY, sha: 's' });

    const first = await readCollectionValue(fakeClient(), 'ghp_pat', FILE, 1_000_000);
    const second = await readCollectionValue(fakeClient(), 'ghp_pat', FILE, 1_030_000);

    expect(first).toBe(BODY);
    expect(second).toBe(BODY);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('acme', 'demo', FILE, 'main', 'ghp_pat');
  });

  it('после TTL перечитывает', async () => {
    const spy = vi.spyOn(github, 'getFileContents').mockResolvedValue({ content: BODY, sha: 's' });

    await readCollectionValue(fakeClient(), 'ghp_pat', FILE, 1_000_000);
    await readCollectionValue(fakeClient(), 'ghp_pat', FILE, 1_000_000 + 61_000);

    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('параллельные чтения делят один запрос (single-flight)', async () => {
    let release!: (v: { content: string; sha: string }) => void;
    const spy = vi.spyOn(github, 'getFileContents').mockImplementation(
      () =>
        new Promise((r) => {
          release = r;
        }),
    );

    const both = Promise.all([
      readCollectionValue(fakeClient(), 'ghp_pat', FILE),
      readCollectionValue(fakeClient(), 'ghp_pat', FILE),
    ]);
    release({ content: BODY, sha: 's' });
    await both;

    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('ошибка не кэшируется', async () => {
    const spy = vi
      .spyOn(github, 'getFileContents')
      .mockRejectedValueOnce(new Error('GitHub 502'))
      .mockResolvedValueOnce({ content: BODY, sha: 's' });

    await expect(readCollectionValue(fakeClient(), 'ghp_pat', FILE)).rejects.toThrow('GitHub 502');
    await expect(readCollectionValue(fakeClient(), 'ghp_pat', FILE)).resolves.toBe(BODY);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('разные файлы, клиенты и contentRoot — разные ключи', async () => {
    const spy = vi.spyOn(github, 'getFileContents').mockResolvedValue({ content: BODY, sha: 's' });

    await readCollectionValue(fakeClient(), 'ghp_pat', FILE, 1000);
    await readCollectionValue(fakeClient(), 'ghp_pat', 'src/content/home/hero.json', 1000);
    await readCollectionValue(fakeClient({ id: 'client2' }), 'ghp_pat', FILE, 1000);
    await readCollectionValue(fakeClient({ contentRoot: 'website' }), 'ghp_pat', FILE, 1000);

    expect(spy).toHaveBeenCalledTimes(4);
    // contentRoot добавляется на границе GitHub-вызова (CMS-F1), не в ключе схемы
    expect(spy).toHaveBeenLastCalledWith('acme', 'demo', `website/${FILE}`, 'main', 'ghp_pat');
  });

  it('публикация коллекции сбрасывает её кэш — следующий читатель видит свежее', async () => {
    const db = createDb();
    const SCHEMA = {
      version: 1,
      collections: {
        faq: { kind: 'array', filePath: FILE, itemSchema: FAQ_ITEM_SCHEMA },
      },
    };
    vi.spyOn(github, 'getFileContents').mockImplementation(async (_o, _r, path) => {
      if (path === 'content.schema.json') return { content: JSON.stringify(SCHEMA), sha: 'sc' };
      return { content: BODY, sha: 'faq-sha' };
    });
    vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    // греем кэш значения
    await readCollectionValue(fakeClient(), 'ghp_pat', FILE);

    saveDraft(db, 'client1', 'faq', [{ id: 'q2', question: 'Как?', answer: 'Так.' }]);
    await publishCollection(db, fakeClient(), 'faq', ENCRYPTION_KEY);

    const readSpy = vi
      .spyOn(github, 'getFileContents')
      .mockResolvedValue({ content: '["новое"]', sha: 'faq-sha-2' });
    readSpy.mockClear();
    await expect(readCollectionValue(fakeClient(), 'ghp_pat', FILE)).resolves.toBe('["новое"]');
    expect(readSpy).toHaveBeenCalledTimes(1);
  });

  it('sha для публикации читается ЖИВЬЁМ даже при горячем кэше значения', async () => {
    const db = createDb();
    const SCHEMA = {
      version: 1,
      collections: {
        faq: { kind: 'array', filePath: FILE, itemSchema: FAQ_ITEM_SCHEMA },
      },
    };
    vi.spyOn(github, 'getFileContents').mockImplementation(async (_o, _r, path) => {
      if (path === 'content.schema.json') return { content: JSON.stringify(SCHEMA), sha: 'sc' };
      return { content: BODY, sha: 'live-sha' };
    });
    const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);

    await readCollectionValue(fakeClient(), 'ghp_pat', FILE);
    saveDraft(db, 'client1', 'faq', [{ id: 'q2', question: 'Как?', answer: 'Так.' }]);
    await publishCollection(db, fakeClient(), 'faq', ENCRYPTION_KEY);

    // sha в PUT — из живого чтения, а не из закэшированного значения
    expect(putSpy.mock.calls[0]![6]).toBe('live-sha');
  });
});

// Drift-guard пакета 1: роуты чтения обязаны ходить через кэш значений, а
// публикация — сбрасывать его. Прямой getFileContents в роутах вернул бы
// холодный старт обратно, молча.
describe('кэш значений подключён (drift-guard)', () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

  it('routes/content.ts читает коллекции только через readCollectionValue', () => {
    const src = read('../../routes/content.ts');
    expect(src).toMatch(/readCollectionValue\(client, pat, collection\.filePath\)/);
    // единственное чтение файлов в роуте — картинки превью (бинарь)
    expect(src).not.toMatch(/\bgetFileContents\(/);
  });

  it('publishCollection сбрасывает кэш опубликованной коллекции', () => {
    const src = read('../content-service.ts');
    expect(src).toMatch(/invalidateCollectionValue\(client, collection\.filePath\)/);
  });
});

/**
 * CMS-F21 (живой прогон 2026-08-31, §10.6 D).
 *
 * Черновик товара с одними названием и категорией не сохранялся: 400
 * «обязательное поле» у `shortDescription` и `image`. Послабление для
 * черновика при этом было — просто обходилось стороной. Сходятся две вещи:
 * форма шлёт незаполненные поля ПУСТЫМИ СТРОКАМИ (а не отсутствующими
 * ключами), а схема каталога выражает обязательность через `minLength: 1`,
 * а не списком `required`. Фильтр смотрел ровно на ключевое слово
 * `required` — и `minLength` проезжал насквозь.
 *
 * Тесты нарочно идут по ЗНАЧЕНИЯМ, а не по исходнику: урок CMS-F19 —
 * drift-guard подтверждает, что код написан, а не что он работает.
 */
describe('validateCollectionValue — черновику прощается незаполненность (CMS-F21)', () => {
  const schema = {
    type: 'object',
    properties: {
      title: { type: 'string', minLength: 1, maxLength: 50 },
      shortDescription: { type: 'string', minLength: 1, maxLength: 200 },
      rating: { type: 'number', maximum: 5 },
    },
    required: ['title', 'shortDescription'],
  } as Record<string, unknown>;

  const draft = (value: unknown) => validateCollectionValue(schema, 'singleton', value, true);
  const publish = (value: unknown) => validateCollectionValue(schema, 'singleton', value, false);

  it('пустая строка в обязательном поле — черновик сохраняется', () => {
    // Ровно то, что шлёт форма товара: ключ есть, значение пустое.
    expect(draft({ title: 'Черновик', shortDescription: '' }).ok).toBe(true);
  });

  it('одни пробелы — тоже «не заполнено», а не «заполнено неверно»', () => {
    expect(draft({ title: 'Черновик', shortDescription: '   ' }).ok).toBe(true);
  });

  it('отсутствующий ключ по-прежнему прощается (поведение QA-9 не сломано)', () => {
    expect(draft({ title: 'Черновик' }).ok).toBe(true);
  });

  it('ЗАПОЛНЕННОЕ, но неверное черновику НЕ прощается', () => {
    const tooLong = draft({ title: 'x'.repeat(51), shortDescription: 'есть' });
    expect(tooLong.ok).toBe(false);
    expect(tooLong.ok ? [] : tooLong.errors.map((e) => e.path)).toContain('/title');
  });

  it('неверный ТИП черновику не прощается — пустой строкой это не является', () => {
    const badType = draft({ title: 'Черновик', shortDescription: 'есть', rating: 'пять' });
    expect(badType.ok).toBe(false);
  });

  it('число вне границ черновику не прощается', () => {
    expect(draft({ title: 'Черновик', shortDescription: 'есть', rating: 99 }).ok).toBe(false);
  });

  it('публикация остаётся строгой: та же пустая строка отклоняется', () => {
    const result = publish({ title: 'Готово', shortDescription: '' });
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.errors.map((e) => e.path)).toContain('/shortDescription');
  });

  it('в массиве прощение адресное: пустое у одного элемента, ошибка у другого', () => {
    const arraySchema = {
      type: 'object',
      properties: { name: { type: 'string', minLength: 1, maxLength: 5 } },
      required: ['name'],
    } as Record<string, unknown>;
    const result = validateCollectionValue(
      arraySchema,
      'array',
      [{ name: '' }, { name: 'слишком длинное' }],
      true,
    );
    expect(result.ok).toBe(false);
    const paths = result.ok ? [] : result.errors.map((e) => e.path);
    expect(paths).toContain('/1/name');
    expect(paths).not.toContain('/0/name');
  });
});

/**
 * §5.3 (CMS-F5): `ajv.compile` — генератор кода, и звался он на КАЖДУЮ
 * валидацию: на каждое сохранение черновика, каждую публикацию, каждую запись
 * товара. Схема при этом одна и та же (она меняется только пересборкой сайта),
 * а процесс портала — один на всех клиентов.
 */
describe('кэш скомпилированных валидаторов', () => {
  const schemaA = {
    type: 'object',
    properties: { title: { type: 'string' } },
    required: ['title'],
  };

  beforeEach(() => {
    clearValidatorCache();
  });

  it('одна и та же схема компилируется один раз, даже придя новым объектом', () => {
    const compileSpy = vi.spyOn(Ajv2020.prototype, 'compile');

    validateCollectionValue(structuredClone(schemaA), 'singleton', { title: 'а' });
    validateCollectionValue(structuredClone(schemaA), 'singleton', { title: 'б' });

    expect(compileSpy).toHaveBeenCalledTimes(1);
    compileSpy.mockRestore();
  });

  it('порядок ключей в схеме не порождает второй компиляции', () => {
    const compileSpy = vi.spyOn(Ajv2020.prototype, 'compile');

    validateCollectionValue(
      { type: 'object', properties: { title: { type: 'string' } } },
      'singleton',
      { title: 'а' },
    );
    validateCollectionValue(
      { properties: { title: { type: 'string' } }, type: 'object' },
      'singleton',
      { title: 'б' },
    );

    expect(compileSpy).toHaveBeenCalledTimes(1);
    compileSpy.mockRestore();
  });

  it('ДРУГАЯ схема компилируется отдельно — кэш не отдаёт чужой валидатор', () => {
    const strict = {
      type: 'object',
      properties: { title: { type: 'string', maxLength: 3 } },
      required: ['title'],
    };

    expect(validateCollectionValue(schemaA, 'singleton', { title: 'длинное' }).ok).toBe(true);
    expect(validateCollectionValue(strict, 'singleton', { title: 'длинное' }).ok).toBe(false);
  });

  it('переиспользованный валидатор не тащит ошибки прошлого запуска', () => {
    const bad = validateCollectionValue(schemaA, 'singleton', {});
    expect(bad.ok).toBe(false);
    const good = validateCollectionValue(schemaA, 'singleton', { title: 'есть' });
    expect(good.ok).toBe(true);
  });

  it('ReDoS-guard срабатывает и на закэшированной схеме — он стоит ДО кэша', () => {
    const evil = {
      type: 'object',
      properties: { s: { type: 'string', pattern: '(a+)+$' } },
    };
    expect(() => validateCollectionValue(evil, 'singleton', { s: 'a' })).toThrow();
    // Второй заход обязан упасть так же: если бы guard прятался за кэшем,
    // первая же компиляция «узаконила» бы схему навсегда.
    expect(() => validateCollectionValue(evil, 'singleton', { s: 'a' })).toThrow();
  });
});
