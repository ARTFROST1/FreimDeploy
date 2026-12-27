import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { projects } from '../../i18n/projects';

/**
 * Замок волны 5 на зону «экраны проекта».
 *
 * Drift-guard, а не рендер-тест: `ui/vitest.config.ts` не поднимает jsdom
 * (инвариант 5 карты docs/map/ui.md), поэтому `.tsx` читается текстом — тот же
 * приём, что в `confirm-wiring.test.ts` и `page-destructive-usage.test.ts`.
 *
 * Стережёт три разные вещи, и все три уже ломались руками:
 *
 * 1. **Подпись, зашитая обратно в JSX.** Словарь ценен ровно до первой строки
 *    мимо него: одна страница начинает говорить своими словами, и «где живут
 *    подписи» перестаёт иметь ответ. Проверяется грубо и надёжно — в этих
 *    восьми файлах ВНЕ комментариев не должно остаться ни одной кириллической
 *    буквы. Ключи словаря латинские, значения лежат в `i18n/projects.ts`,
 *    поэтому исключений у правила сегодня нет; появится законное (скажем,
 *    кириллица внутри регулярного выражения) — его сюда добавляют поимённо, а
 *    не ослабляют проверку.
 *
 * 2. **Ключ без префикса зоны.** Хаб склеивает шесть модулей ПЛОСКО, и
 *    одинаковое имя в двух модулях молча перекрывает соседа. Арифметику ловит
 *    `ui/src/i18n/__tests__/i18n.test.ts`; здесь — причина, по которой она не
 *    срабатывает: имя, начинающееся с имени зоны.
 *
 * 3. **Подпись ШАГА деплоя, уехавшая в словарь.** `Installing dependencies` и
 *    `Building release` — не подписи интерфейса, а ДАННЫЕ:
 *    `ui/src/lib/deploy-log-sources.ts` разбирает по ним уже сохранённые логи
 *    на «сборку» и «платформу». Переименуй их (а перевод — это
 *    переименование), и вывод сборки молча уедет во вкладку платформы на
 *    каждом деплое, который уже лежит в базе. Их место — в
 *    `packages/shared/src/constants/deploy-steps.ts` и в пайплайне, см. карту
 *    docs/map/pipeline.md.
 */

const PAGES_DIR = resolve(import.meta.dirname, '../../pages');

/** Восемь экранов проекта — зона агента B волны 5. */
const PAGES = [
  'project-overview.tsx',
  'project-deploys.tsx',
  'project-domain.tsx',
  'project-env.tsx',
  'project-logs.tsx',
  'project-settings.tsx',
  'service-detail.tsx',
  'deploy-console.tsx',
] as const;

/** Комментарии не в счёт: они по-русски объясняют ПОЧЕМУ, и это правильно. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function page(name: string): string {
  return readFileSync(join(PAGES_DIR, name), 'utf8');
}

describe('волна 5: подписи экранов проекта живут в словаре', () => {
  it('зона не опустела — иначе тест зелен впустую', () => {
    expect(PAGES.length).toBe(8);
    expect(Object.keys(projects).length).toBeGreaterThan(150);
  });

  it('в разметке не осталось кириллицы — только ключи словаря', () => {
    const offenders: string[] = [];
    for (const name of PAGES) {
      for (const hit of stripComments(page(name)).match(/[А-Яа-яЁё][^\n]{0,50}/g) ?? []) {
        offenders.push(`${name}: ${hit.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('каждая страница берёт подписи из словаря панели', () => {
    for (const name of PAGES) {
      expect(page(name), name).toMatch(/from '@\/i18n'/);
    }
  });

  it('ключи зоны начинаются с её имени — плоская склейка не прощает тёзок', () => {
    const wrong = Object.keys(projects).filter((key) => !key.startsWith('projects'));
    expect(wrong).toEqual([]);
  });

  it('подписи шагов деплоя в словарь не уехали — это данные, а не подписи', () => {
    // Разбор сохранённых логов (`classifyDeployLog`) держится на этих двух
    // строках; их копия в словаре — приглашение «перевести» и сломать историю.
    const STEP_LABELS = ['Installing dependencies', 'Building release'];
    const values = Object.values(projects).map((v) =>
      typeof v === 'string' ? v : String(v as unknown),
    );
    for (const label of STEP_LABELS) {
      expect(values.filter((v) => v.includes(label))).toEqual([]);
    }
  });

  it('в словаре зоны нет имён с диска клиента', () => {
    // Та же рамка, что в `AGENTS.md`: команда, путь и переменная — не подписи.
    // Общий замок стоит в `ui/src/i18n/__tests__/i18n.test.ts`; здесь дописаны
    // имена, которые попадаются именно на экранах проекта.
    const FROZEN = [/frostdeploy\.json/, /\bfd-[a-z]/, /sudo frostdeploy/, /\/srv\/frostdeploy/];
    const offenders = Object.entries(projects)
      .filter(([, v]) => typeof v === 'string' && FROZEN.some((re) => re.test(v)))
      .map(([k]) => k);
    expect(offenders).toEqual([]);
  });
});
