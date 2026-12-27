import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  prefetch,
  consumePrefetched,
  prefetchedOr,
  clearPrefetch,
  prefetchStats,
  PREFETCH_TTL_MS,
  MAX_PREFETCH_ENTRIES,
  MAX_PREFETCH_IN_FLIGHT,
} from '../lib/prefetch.js';

// Ускорение портала, пакет 3 (2026-08-19): данные экрана начинают грузиться
// на наведении/фокусе, до клика. Кэш промисов — НЕ замена свежести: TTL
// короткий, выдача одноразовая, ошибка не залипает.
describe('prefetch', () => {
  beforeEach(() => {
    clearPrefetch();
  });

  it('отдаёт прогретый промис, не вызывая фабрику повторно', async () => {
    const factory = vi.fn(async () => 'value');
    prefetch('k', factory, 1000);

    const taken = consumePrefetched<string>('k', 1500);
    expect(taken).not.toBeNull();
    await expect(taken!).resolves.toBe('value');
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('выдача одноразовая — второй consume уже пуст', async () => {
    prefetch('k', async () => 'v', 1000);
    await consumePrefetched<string>('k', 1000)!;
    expect(consumePrefetched('k', 1000)).toBeNull();
  });

  it('без прогрева consume пуст, а prefetchedOr зовёт фабрику', async () => {
    expect(consumePrefetched('cold', 0)).toBeNull();
    const factory = vi.fn(async () => 42);
    await expect(prefetchedOr('cold', factory, 0)).resolves.toBe(42);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('протухший прогрев не используется — данные не должны быть старыми', async () => {
    const stale = vi.fn(async () => 'stale');
    prefetch('k', stale, 0);
    // Промис отработал, но с момента прогрева прошло больше TTL.
    const fresh = vi.fn(async () => 'fresh');
    await expect(prefetchedOr('k', fresh, PREFETCH_TTL_MS + 1)).resolves.toBe('fresh');
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it('повторный прогрев того же ключа в пределах TTL не дублирует запрос', () => {
    const factory = vi.fn(async () => 'v');
    prefetch('k', factory, 1000);
    prefetch('k', factory, 1200);
    prefetch('k', factory, 1400);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('не запускает больше MAX_PREFETCH_IN_FLIGHT запросов разом', () => {
    const factories = Array.from({ length: MAX_PREFETCH_IN_FLIGHT + 2 }, () =>
      vi.fn(() => new Promise<string>(() => {})),
    );
    factories.forEach((f, i) => prefetch(`k${i}`, f, 1000));

    const started = factories.filter((f) => f.mock.calls.length > 0).length;
    expect(started).toBe(MAX_PREFETCH_IN_FLIGHT);
    expect(prefetchStats().inFlight).toBe(MAX_PREFETCH_IN_FLIGHT);
  });

  it('освободившийся слот снова принимает прогрев', async () => {
    let release!: (v: string) => void;
    prefetch('busy', () => new Promise<string>((r) => (release = r)), 1000);
    release('done');
    await Promise.resolve();
    await Promise.resolve();
    expect(prefetchStats().inFlight).toBe(0);
  });

  it('не растёт бесконечно: старейшая запись вытесняется', async () => {
    for (let i = 0; i < MAX_PREFETCH_ENTRIES + 3; i++) {
      prefetch(`k${i}`, async () => i, 1000 + i);
      // ждём разрешения, чтобы не упереться в лимит одновременных
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(prefetchStats().size).toBeLessThanOrEqual(MAX_PREFETCH_ENTRIES);
    expect(consumePrefetched('k0', 1000)).toBeNull();
  });

  it('упавший прогрев не залипает: следующий запрос идёт заново и без unhandled rejection', async () => {
    const failing = vi.fn(async () => {
      throw new Error('сеть');
    });
    prefetch('k', failing, 1000);
    // даём промису упасть — внутренний catch обязан его погасить
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const retry = vi.fn(async () => 'ok');
    await expect(prefetchedOr('k', retry, 1100)).resolves.toBe('ok');
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('если потребитель забрал промис до падения — ошибку видит он сам', async () => {
    prefetch(
      'k',
      async () => {
        throw new Error('сеть');
      },
      1000,
    );
    const taken = consumePrefetched<string>('k', 1000);
    await expect(taken!).rejects.toThrow('сеть');
  });
});

// Drift-guard: прогрев работает только если обе стороны зовут ОДИН модуль и
// одинаковые ключи. Читаем исходники файлами (тесты не импортируют .tsx —
// react не установлен на этапе тестов CI).
describe('прогрев подключён к экранам (drift-guard)', () => {
  const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

  it('App греет листинг и категории на наведении/фокусе кнопки каталога', () => {
    const src = read('App.tsx');
    expect(src).toMatch(/from '\.\/lib\/prefetch'/);
    expect(src).toMatch(/catalogListKey\(name\), \(\) => listEntries\(name\)/);
    expect(src).toMatch(/collectionKey\('categories'\), \(\) => fetchCollection\('categories'\)/);
    expect(src).toMatch(/onPointerEnter=\{\(\) => prefetchCatalog\(name\)\}/);
    expect(src).toMatch(/onFocus=\{\(\) => prefetchCatalog\(name\)\}/);
    // выход из аккаунта не оставляет прогретые данные следующему входу
    expect(src).toMatch(/clearPrefetch\(\);\n\s*void logout\(\)/);
  });

  it('CatalogLayout забирает прогретое теми же ключами', () => {
    const src = read('CatalogLayout.tsx');
    expect(src).toMatch(/prefetchedOr\(catalogListKey\(collectionName\)/);
    expect(src).toMatch(/prefetchedOr\(collectionKey\('categories'\)/);
    expect(src).toMatch(/prefetchedOr\(entryKey\(collectionName, slug\)/);
  });

  it('строка списка греет запись через порог наведения, а не мгновенно', () => {
    const src = read('CatalogList.tsx');
    expect(src).toMatch(/prefetch\(entryKey\(collectionName, entry\.slug\)/);
    expect(src).toMatch(/setTimeout\(onPrefetch, PREFETCH_DWELL_MS\)/);
    expect(src).toMatch(/onPointerLeave=\{cancelDwell\}/);
    // таймер обязан сниматься на размонтировании
    expect(src).toMatch(/useEffect\(\(\) => cancelDwell, \[\]\)/);
  });
});
