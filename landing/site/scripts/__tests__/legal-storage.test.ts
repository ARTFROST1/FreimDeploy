/**
 * Страж расхождения политики конфиденциальности с кодом.
 *
 * ЗАЧЕМ. Раздел «Cookie и локальные хранилища» — единственное место
 * документа, которое обязано перечислить всё, что сайт кладёт в браузер
 * посетителя. Разъезжается он молча и в обе стороны: добавили компонент со
 * своим `sessionStorage` — политика замолчала о нём; выкинули модуль —
 * политика продолжила обещать данные, которых больше нет. Оба случая уже
 * происходили в этом проекте: документ описывал заявки, формы, `app_utm` и
 * `app_cid` спустя месяц после того, как лид-пайплайн был удалён целиком.
 *
 * ЧТО ПРОВЕРЯЕМ. Каждый строковый ключ из `localStorage.setItem('…')` /
 * `sessionStorage.setItem('…')` в `src/**` должен быть описан в
 * `LEGAL.storage`. Обратное направление — тоже: описанного хранилища, которого
 * нет в коде, быть не должно.
 *
 * ЧЕГО НЕ ПРОВЕРЯЕМ. Прозу документа: она пишется человеком и живёт в
 * `src/pages/privacy-policy.astro`. Тест ловит состав, а не формулировки.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LEGAL } from '../../src/config/legal';

const SRC = resolve(process.cwd(), 'src');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === '__tests__' ? [] : walk(full);
    return /\.(astro|ts|tsx|js|mjs)$/.test(name) ? [full] : [];
  });
}

/**
 * Ключи, которые код кладёт в хранилище через переменную, а не литералом:
 * `setItem(KEY_TOTAL, …)`, `setItem(PREFIX + key, …)`. Регулярка их не видит,
 * поэтому ищем объявление константы. Слева — литерал, который обязан быть в
 * файле; справа — как ключ назван в LEGAL.storage.
 */
const DYNAMIC: Record<string, string> = {
  // Tabs.astro: `localStorage.setItem(STORAGE_PREFIX + key, value)`
  'tabs-sync:': 'tabs-sync:*',
  // EngagementTimeTracking.astro: `setCount(KEY_TOTAL | KEY_NEXT, …)`
  uao_active_sec: 'uao_active_sec',
  uao_next_step: 'uao_next_step',
};

function keysInCode(): Set<string> {
  const found = new Set<string>();
  for (const file of walk(SRC)) {
    const src = readFileSync(file, 'utf-8');
    for (const m of src.matchAll(/(?:local|session)Storage\.setItem\(\s*'([^']+)'/g)) {
      found.add(m[1]);
    }
    // Динамические ключи: константа-префикс объявлена рядом строковым литералом.
    for (const [prefix, described] of Object.entries(DYNAMIC)) {
      if (src.includes(`'${prefix}'`)) found.add(described);
    }
  }
  return found;
}

/** Строка документа описывает ключ, если совпадает буквально или перечисляет
 *  его через запятую («uao_active_sec, uao_next_step»). */
function describedKeys(): Set<string> {
  const out = new Set<string>();
  for (const item of LEGAL.storage) {
    if (item.kind === 'cookie') continue; // cookie ставит счётчик, а не наш код
    for (const part of item.key.split(',')) out.add(part.trim());
  }
  return out;
}

describe('политика конфиденциальности: состав хранилищ', () => {
  it('каждый ключ, который пишет код, описан в LEGAL.storage', () => {
    const described = describedKeys();
    const missing = [...keysInCode()].filter((key) => !described.has(key));
    expect(missing, `не описаны в src/config/legal.ts: ${missing.join(', ')}`).toEqual([]);
  });

  it('в LEGAL.storage нет хранилищ, которых больше нет в коде', () => {
    const inCode = keysInCode();
    const stale = [...describedKeys()].filter((key) => !inCode.has(key));
    expect(stale, `описаны, но код их не пишет: ${stale.join(', ')}`).toEqual([]);
  });

  it('обязательным помечено только согласие с cookie', () => {
    const required = LEGAL.storage.filter((s) => s.required).map((s) => s.key);
    expect(required).toEqual(['cookie-consent']);
  });
});
