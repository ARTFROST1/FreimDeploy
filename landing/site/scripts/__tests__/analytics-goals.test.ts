/**
 * Каждая цель в разметке зарегистрирована в `GOALS`.
 *
 * ЗАЧЕМ. `data-goal="..."` — обычная строка: опечатка не ломает ни сборку, ни
 * типы, ни страницу. Она ломает ровно одно — отчёт: цель уходит в Метрику под
 * несуществующим именем, счётчик молча её принимает, и в интерфейсе достижений
 * просто НОЛЬ. Заметить это можно через недели, когда кто-то спросит «а почему
 * никто не копирует команду установки».
 *
 * Реестр `GOALS` — контракт с интерфейсом счётчика: под каждое значение оттуда
 * в Метрике заводится JS-цель с тем же идентификатором
 * (`docs/METRIKA-SETUP.md`). Значит и проверять надо по нему.
 *
 * Читаем `dist/`, а не исходники: цель может приехать из конфига (подвал
 * раздаёт их по id ссылки) — важно, что оказалось в HTML.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GOALS } from '../../src/lib/analytics';

const DIST = resolve(process.cwd(), 'dist');
const REGISTERED = new Set<string>(Object.values(GOALS));

/** HTML-страницы сборки. Витрина панели (`dist/demo/`) — чужое приложение. */
function htmlFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === 'demo' ? [] : htmlFiles(full);
    return name.endsWith('.html') ? [full] : [];
  });
}

interface Found {
  goal: string;
  page: string;
}

function goalsInBuild(): Found[] {
  return htmlFiles(DIST).flatMap((file) => {
    const page = `/${file.slice(DIST.length + 1)}`;
    return [...readFileSync(file, 'utf8').matchAll(/data-goal="([^"]+)"/g)].map((m) => ({
      goal: m[1]!,
      page,
    }));
  });
}

describe('цели аналитики (нужен npm run build)', () => {
  const found = goalsInBuild();

  it('в сборке вообще есть цели — иначе тест ничего не стережёт', () => {
    expect(found.length, 'ни одного data-goal в dist/ — запусти npm run build').toBeGreaterThan(5);
  });

  it('каждая цель из разметки есть в реестре GOALS', () => {
    const unknown = [...new Set(found.filter((f) => !REGISTERED.has(f.goal)).map((f) => `${f.goal} (${f.page})`))];
    expect(
      unknown.sort(),
      `цели нет в src/lib/analytics.ts — в Метрике она не заведена и достижений не будет:\n  ${unknown.join('\n  ')}`,
    ).toEqual([]);
  });

  it('главное действие страницы размечено на всех своих местах', () => {
    // cta_click — «Открыть демо». Он стоит в шапке, первом экране, полосе CTA,
    // демо-блоке, мобильном меню и подвале; если однажды останется одно
    // место, это почти наверняка потеря разметки, а не решение дизайна.
    const cta = found.filter((f) => f.goal === GOALS.CTA_CLICK);
    expect(cta.length, 'cta_click пропал из разметки').toBeGreaterThanOrEqual(4);
  });
});
