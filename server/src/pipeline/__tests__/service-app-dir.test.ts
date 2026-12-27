import { describe, it, expect } from 'vitest';
import { serviceAppDir } from '../deploy-pipeline.js';

/**
 * Канонический вид пути к каталогу приложения сервиса.
 *
 * Схемы `rootDir` (файловая и панельная) запрещают `..` и ведущий слэш, но
 * разрешают хвостовой и двойной: `"apps/web"` и `"apps/web/"` — законные
 * значения ОДНОГО каталога. Раньше разница была косметической (слэши
 * схлопывает ядро), а теперь на строковом равенстве appDir висят обе
 * гарантии общего каталога — пропуск `.env`-симлинка и дедупликация install
 * (инвариант 17 карты пайплайна).
 */
describe('serviceAppDir', () => {
  it('appends rootDir to the release dir', () => {
    expect(serviceAppDir('/rel', 'apps/web')).toBe('/rel/apps/web');
  });

  it('is the release dir itself when rootDir is empty', () => {
    expect(serviceAppDir('/rel', null)).toBe('/rel');
    expect(serviceAppDir('/rel', '')).toBe('/rel');
  });

  // Главное: два законных написания одного каталога дают ОДНУ строку.
  it('gives one and the same path for equivalent rootDir spellings', () => {
    const canonical = serviceAppDir('/rel', 'apps/web');
    for (const spelling of ['apps/web/', 'apps//web', 'apps/web//', 'apps/./web']) {
      expect(serviceAppDir('/rel', spelling)).toBe(canonical);
    }
  });

  // Схемы `..` не пропускают, а «умное» сложение сегментов здесь могло бы
  // создать выход из каталога релиза, которого во входной строке не было, —
  // поэтому сегмент остаётся как есть, а не резолвится.
  it('does not resolve "..", only drops empty and "." segments', () => {
    expect(serviceAppDir('/rel', 'apps/../web')).toBe('/rel/apps/../web');
  });
});
