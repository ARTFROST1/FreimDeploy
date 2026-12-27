import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

import { shouldSeedForm } from '../form-seed';
import {
  serviceFormFields,
  isServiceFormDirty,
  SERVICE_CONFIG_FIELDS,
  SERVICE_LIMIT_FIELDS,
  type ServiceFormFields,
  type ServiceFormSource,
} from '../service-settings-form';

const SRC = resolve(import.meta.dirname, '../..');

function service(over: Partial<ServiceFormSource> = {}): ServiceFormSource {
  return {
    rootDir: null,
    buildCmd: 'npm run build',
    startCmd: null,
    outputDir: 'dist',
    healthcheckPath: '/',
    domain: null,
    memMax: null,
    cpuQuota: null,
    limitNofile: null,
    ...over,
  };
}

function draftOf(over: Partial<ServiceFormFields> = {}): ServiceFormFields {
  return { ...serviceFormFields(service()), ...over };
}

describe('shouldSeedForm', () => {
  it('засевает первый раз и при смене сущности', () => {
    expect(shouldSeedForm(null, 'svc-1')).toBe(true);
    expect(shouldSeedForm('svc-1', 'svc-2')).toBe(true);
  });

  it('повторный ответ той же сущности форму не трогает', () => {
    // Ровно этот случай приносит рефетч по возвращении фокуса в окно.
    expect(shouldSeedForm('svc-1', 'svc-1')).toBe(false);
  });

  it('без идентичности засевать нечего', () => {
    expect(shouldSeedForm(null, undefined)).toBe(false);
    expect(shouldSeedForm('svc-1', '')).toBe(false);
  });
});

describe('serviceFormFields', () => {
  it('null превращается в пустую строку — иначе input станет uncontrolled', () => {
    const fields = serviceFormFields(service());
    expect(fields.rootDir).toBe('');
    expect(fields.startCmd).toBe('');
    expect(fields.domain).toBe('');
    expect(fields.limitNofile).toBe('');
  });

  it('число лимита открытых файлов приходит строкой', () => {
    expect(serviceFormFields(service({ limitNofile: 65536 })).limitNofile).toBe('65536');
  });

  it('нулевой лимит — это значение, а не «пусто»', () => {
    expect(serviceFormFields(service({ limitNofile: 0 })).limitNofile).toBe('0');
  });
});

describe('isServiceFormDirty', () => {
  it('нетронутая форма чистая', () => {
    expect(isServiceFormDirty(service(), draftOf(), SERVICE_CONFIG_FIELDS)).toBe(false);
    expect(isServiceFormDirty(service(), draftOf(), SERVICE_LIMIT_FIELDS)).toBe(false);
  });

  it('видит правку своего набора полей', () => {
    const draft = draftOf({ buildCmd: 'pnpm build' });
    expect(isServiceFormDirty(service(), draft, SERVICE_CONFIG_FIELDS)).toBe(true);
  });

  it('правка лимитов не зажигает пометку над конфигурацией сборки', () => {
    // Две кнопки «Сохранить», каждая отправляет только свои поля — общая
    // пометка загоралась бы над карточкой, в которой ничего не трогали.
    const draft = draftOf({ memMax: '512M' });
    expect(isServiceFormDirty(service(), draft, SERVICE_CONFIG_FIELDS)).toBe(false);
    expect(isServiceFormDirty(service(), draft, SERVICE_LIMIT_FIELDS)).toBe(true);
  });

  it('пробелы не считаются правкой — на сервер уезжает trim()', () => {
    expect(
      isServiceFormDirty(service(), draftOf({ outputDir: ' dist ' }), SERVICE_CONFIG_FIELDS),
    ).toBe(false);
  });

  it('сервис ещё не загружен — грязи нет', () => {
    expect(isServiceFormDirty(undefined, draftOf({ buildCmd: 'x' }), SERVICE_CONFIG_FIELDS)).toBe(
      false,
    );
  });

  it('наборы полей не пересекаются и вместе покрывают всю форму', () => {
    const all = [...SERVICE_CONFIG_FIELDS, ...SERVICE_LIMIT_FIELDS];
    expect(new Set(all).size).toBe(all.length);
    expect(new Set(all)).toEqual(new Set(Object.keys(serviceFormFields(service()))));
  });
});

/**
 * Drift-guard (инвариант 5 карты docs/map/ui.md): jsdom в проекте `ui` не
 * поднимается, поэтому `.tsx` читается как текст.
 *
 * Инвариант 10 — про приём, а не про одну страницу: безусловный
 * `useEffect(..., [data])`, льющий ответ query в `useState`, теряет
 * несохранённое при любом рефетче. С `refetchOnWindowFocus` в `ui/src/app.tsx`
 * рефетч гарантирован — достаточно уйти на другую вкладку браузера.
 */
function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : walk(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe('§3.24a: формы с явным «Сохранить» засеваются один раз', () => {
  it('настройки сервиса засеваются по идентичности сервиса', () => {
    const src = readFileSync(resolve(SRC, 'pages/service-detail.tsx'), 'utf8');
    expect(src).toContain("from '@/lib/form-seed'");
    expect(src).toContain('shouldSeedForm(seededServiceIdRef.current, service.id)');
    // Безусловный засев ушёл вместе с полями.
    expect(src).not.toContain('setBuildCmd(service.buildCmd');
  });

  it('несохранённое видно рядом с обеими кнопками', () => {
    const src = readFileSync(resolve(SRC, 'pages/service-detail.tsx'), 'utf8');
    expect(src).toContain('configDirty');
    expect(src).toContain('limitsDirty');
  });

  it('правило засева — одно на панель, второй копии условия нет', () => {
    const copies = walk(SRC).filter((f) => {
      if (f.endsWith('lib/form-seed.ts') || f.endsWith('lib/project-settings-form.ts'))
        return false;
      return /seeded\w*Id\w*\.current\s*!==/.test(readFileSync(f, 'utf8'));
    });
    expect(copies.map((f) => f.slice(SRC.length + 1))).toEqual([]);
  });
});
