/**
 * Покрытие витрины: каждый эндпоинт, который умеет звать панель, должен быть
 * известен демо-режиму.
 *
 * ЗАЧЕМ. Дыра в покрытии проявляется у гостя, а не у нас: `install.ts` на
 * незнакомый роут пишет `console.warn` и отдаёт `{success:true,data:null}` —
 * страница не падает, она показывает ПУСТОТУ. Экран трафика без трафика,
 * список аккаунтов без аккаунтов, карточка базы, которой «нет». Именно так и
 * было: пять эндпоинтов (`traffic`, `certificates`, `database`,
 * `github-app/status`, `users`/`audit`) уехали в витрину молча и нашлись
 * только при ручном обходе всех страниц.
 *
 * Тест читает ИСХОДНИКИ, а не выполняет запросы: адреса в `ui/src/api/*.ts` —
 * шаблонные строки, и сопоставить их с таблицей роутов дешевле и надёжнее,
 * чем поднимать браузер.
 *
 * ЧЕГО ОН НЕ ЛОВИТ. Адрес, собранный из переменной (`api.get(url)`), — его в
 * исходнике не видно. Такие места остаются на ручной обход; их немного, и
 * каждое исключение перечислено ниже поимённо.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const API_DIR = path.resolve(import.meta.dirname, '..', '..', 'api');
const INSTALL = path.resolve(import.meta.dirname, '..', 'install.ts');

/**
 * `/api/projects/${id}/traffic?days=7` → `GET /api/projects/<param>/traffic`.
 * Параметр обозначается словом, а не звёздочкой: `*` со слэшем закрывает
 * блочный комментарий прямо посреди фразы, и файл перестаёт разбираться.
 */
const HOLE = '\u0001';

function normalize(method: string, raw: string): string {
  // Полные подстановки заменяем маркером; оставшийся `${` — это вложенный
  // шаблон (`runs${qs ? `?${qs}` : ''}`), до конца которого регулярка не
  // дочитала: всё от него — строка запроса, её отрезаем.
  let path = raw.replace(/\$\{[^{}]*\}/g, HOLE);
  const unclosed = path.indexOf('${');
  if (unclosed !== -1) path = path.slice(0, unclosed);

  const segments = (path.split('?')[0] ?? '').split('/').map((seg) => {
    if (seg.startsWith(':')) return '*';
    // Целый сегмент из подстановки — параметр пути.
    if (seg === HOLE) return '*';
    // Подстановка ВНУТРИ сегмента — дописанная строка запроса (`env${query}`).
    return seg.split(HOLE)[0] ?? '';
  });
  return `${method.toUpperCase()} ${segments.join('/')}`;
}

/** Адреса, которые панель реально запрашивает, — из `api.<method>('...')`. */
function endpointsInApi(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const name of readdirSync(API_DIR)) {
    if (!name.endsWith('.ts')) continue;
    const src = readFileSync(path.join(API_DIR, name), 'utf8');
    // api.get<T>('/api/…') либо api.post(`/api/…`) — кавычки любые, дженерик
    // необязателен; берём только литералы, начинающиеся с `/api/`.
    const re =
      /\bapi\.(get|post|put|patch|delete)\s*(?:<[^>]*>)?\s*\(\s*[`'"](\/api\/[^`'"]*)[`'"]/g;
    for (const m of src.matchAll(re)) {
      const key = normalize(m[1] ?? '', m[2] ?? '');
      found.set(key, [...(found.get(key) ?? []), name]);
    }
  }
  return found;
}

/** Роуты, известные витрине, — из `on('METHOD', '/api/…')`. */
function routesInDemo(): Set<string> {
  const src = readFileSync(INSTALL, 'utf8');
  const routes = new Set<string>();
  for (const m of src.matchAll(/\bon\(\s*'([A-Z]+)'\s*,\s*'([^']+)'/g)) {
    routes.add(normalize(m[1] ?? '', m[2] ?? ''));
  }
  return routes;
}

/**
 * Известные исключения — эндпоинты, до которых витрина дойти не может.
 * Каждый обязан быть объяснён: пустой список исключений лучше длинного, а
 * необъяснённое исключение через полгода неотличимо от забытой дыры.
 */
const EXPECTED_GAPS = new Map<string, string>();

describe('витрина: покрытие эндпоинтов', () => {
  const api = endpointsInApi();
  const demo = routesInDemo();

  it('в исходниках вообще нашлись адреса — иначе тест ничего не стережёт', () => {
    expect(api.size).toBeGreaterThan(40);
    expect(demo.size).toBeGreaterThan(40);
  });

  it('каждый адрес панели известен демо-режиму', () => {
    const missing = [...api.entries()]
      .filter(([key]) => !demo.has(key) && !EXPECTED_GAPS.has(key))
      .map(([key, files]) => `${key}  (${[...new Set(files)].join(', ')})`);

    expect(
      missing,
      `витрина не знает этих эндпоинтов и молча отдаст пустоту:\n  ${missing.join('\n  ')}`,
    ).toEqual([]);
  });

  it('исключения не протухли — каждое всё ещё существует в api/', () => {
    const stale = [...EXPECTED_GAPS.keys()].filter((key) => !api.has(key));
    expect(stale, `исключение больше не нужно: ${stale.join(', ')}`).toEqual([]);
  });
});

describe('витрина: честные отказы', () => {
  const src = readFileSync(INSTALL, 'utf8');

  /**
   * Правило витрины: она не принимает чужой секрет или адрес так, будто это
   * сработало. Список закрыт намеренно — новое действие с вводом секрета
   * добавляется сюда вместе с отказом, а не «как-нибудь потом».
   */
  const MUST_REFUSE: [method: string, path: string, what: string][] = [
    ['POST', '/api/servers', 'подключение сервера по SSH'],
    ['PUT', '/api/settings/password', 'смена пароля'],
    ['POST', '/api/users', 'создание аккаунта'],
    ['PUT', '/api/backups/config', 'доступы к S3'],
    ['POST', '/api/backups/servers/:id/provision', 'раскатка агента на сервер'],
  ];

  it.each(MUST_REFUSE)('%s %s отвечает отказом (%s)', (method, routePath) => {
    const at = src.indexOf(`on('${method}', '${routePath}'`);
    expect(at, `роут ${method} ${routePath} исчез из install.ts`).toBeGreaterThan(-1);
    // Тело обработчика — до следующей регистрации роута.
    const next = src.indexOf("\non('", at + 1);
    const body = src.slice(at, next === -1 ? undefined : next);
    expect(
      body.includes('showcase('),
      `${method} ${routePath} отвечает успехом вместо честного отказа`,
    ).toBe(true);
  });

  it('токен GitHub не сохраняется молча', () => {
    const at = src.indexOf("on('PUT', '/api/settings'");
    const body = src.slice(at, src.indexOf("\non('", at + 1));
    expect(body.includes('github_pat') && body.includes('showcase(')).toBe(true);
  });
});
