/**
 * Список маршрутов витрины в `build-demo.mjs` держится в синхроне с фикстурами
 * панели.
 *
 * ЗАЧЕМ. GitHub Pages отдаёт ОДНУ 404-страницу на весь сайт, из корня;
 * вложенный `demo/404.html` не отдаётся никогда. Поэтому глубокие адреса
 * витрины раскладываются файлами: у каждого экрана свой `index.html`, то есть
 * честный 200. Список этих адресов явный — и разъезжается он молча: добавили
 * проект в фикстуры, ссылка на него ведёт на 404 лендинга, а сборка при этом
 * зелёная.
 *
 * ЧТО ЛОВИМ. Проект или сервис, появившийся (или исчезнувший) в
 * `ui/src/demo/fixtures.ts`, но не отражённый в `build-demo.mjs`.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEMO_PROJECTS, DEMO_SERVERS, demoRoutes } from '../build-demo.mjs';

const FIXTURES = resolve(process.cwd(), '../../ui/src/demo/fixtures.ts');
const source = readFileSync(FIXTURES, 'utf8');

/** Идентификаторы проектов витрины — константы `PRJ_*` в фикстурах. */
function projectIdsInFixtures(): string[] {
  return [...source.matchAll(/export const PRJ_[A-Z_]+ = '([^']+)';/g)].map((m) => m[1]!);
}

/**
 * Имена сервисов по проекту — из таблицы `services`. Разбираем текстом, а не
 * импортом: фикстуры тянут за собой `@fd/shared`, которого у этого пакета нет.
 */
function servicesInFixtures(): Record<string, string[]> {
  const start = source.indexOf('export const services:');
  const body = source.slice(start, source.indexOf('\nexport const', start + 1));
  const out: Record<string, string[]> = {};
  // `[PRJ_ATLAS]: [ … ]` — ключ группы, дальше `name: 'bot'` внутри неё.
  const groups = [...body.matchAll(/\[(PRJ_[A-Z_]+)\]:\s*\[/g)];
  for (const [i, group] of groups.entries()) {
    const from = group.index! + group[0].length;
    const to = i + 1 < groups.length ? groups[i + 1]!.index! : body.length;
    const slice = body.slice(from, to);
    const constName = group[1]!;
    const idMatch = source.match(new RegExp(`export const ${constName} = '([^']+)';`));
    const project = idMatch![1]!;
    out[project] = [...slice.matchAll(/^\s{6}name: '([^']+)',/gm)].map((m) => m[1]!);
  }
  return out;
}

describe('маршруты витрины', () => {
  it('фикстуры вообще разобрались — иначе тест ничего не стережёт', () => {
    expect(projectIdsInFixtures().length).toBeGreaterThan(3);
    expect(Object.keys(servicesInFixtures()).length).toBeGreaterThan(3);
  });

  it('в build-demo.mjs перечислены ровно те же проекты', () => {
    expect(Object.keys(DEMO_PROJECTS).sort()).toEqual(projectIdsInFixtures().sort());
  });

  it('у проекта с несколькими сервисами перечислены все его сервисы', () => {
    const fixtures = servicesInFixtures();
    for (const [project, services] of Object.entries(DEMO_PROJECTS)) {
      const real = fixtures[project] ?? [];
      // Один сервис — отдельного экрана у него нет: вкладки живут на проекте.
      const expected = real.length > 1 ? real : [];
      expect([...services].sort(), `сервисы ${project} разошлись`).toEqual(expected.sort());
    }
  });

  /**
   * Пробел, найденный 2026-09-06 волной «версия и „О программе“»: тест сторожил
   * ТОЛЬКО проекты и сервисы, а раздел настроек — нет. Новый `settings/about`
   * попал в роутер панели, не попал в этот список, и оба набора тестов остались
   * зелёными — при том что на витрине страница отдавала бы 404 лендинга.
   * Разъезжается это ровно так же молча, как проекты, и стоить должно так же
   * дёшево.
   */
  it('каждый маршрут настроек из роутера панели разложен файлом', () => {
    const router = readFileSync(resolve(process.cwd(), '../../ui/src/router.tsx'), 'utf8');
    const settingsStart = router.indexOf('element: <SettingsLayout />');
    const settingsEnd = router.indexOf('<Navigate to="/settings/backups"');
    expect(settingsStart, 'в роутере не нашлась оболочка настроек').toBeGreaterThan(0);
    expect(settingsEnd, 'в роутере не нашёлся редирект со старого /backups').toBeGreaterThan(0);
    const settingsBlock = router.slice(settingsStart, settingsEnd);
    const inRouter = [...settingsBlock.matchAll(/\{ path: '([a-z-]+)'/g)].map(
      (m) => `settings/${m[1]!}`,
    );

    expect(inRouter.length, 'из роутера не разобралось ни одного маршрута настроек').toBeGreaterThan(
      3,
    );
    const laidOut = new Set(demoRoutes());
    for (const route of inRouter) {
      expect(laidOut.has(route), `«${route}» есть в роутере, но не разложен витриной`).toBe(true);
    }
  });

  it('личный аккаунт доступен по глубокому адресу витрины', () => {
    const router = readFileSync(resolve(process.cwd(), '../../ui/src/router.tsx'), 'utf8');
    expect(router).toContain("path: 'account'");
    expect(demoRoutes()).toContain('account');
  });

  it('каждый маршрут — относительный путь без ведущего слэша', () => {
    for (const route of demoRoutes()) {
      expect(route.startsWith('/'), `«${route}» начинается со слэша`).toBe(false);
      expect(route.endsWith('/'), `«${route}» заканчивается слэшем`).toBe(false);
    }
  });

  it('серверы витрины совпадают с фикстурами', () => {
    const ids = [...source.matchAll(/export const SRV_[A-Z_]+ = '([^']+)';/g)].map((m) => m[1]!);
    expect(ids.length).toBeGreaterThan(1);
    expect([...DEMO_SERVERS].sort()).toEqual(ids.sort());
  });
  it('каждая вкладка сервера из роутера разложена файлом', () => {
    const router = readFileSync(resolve(process.cwd(), '../../ui/src/router.tsx'), 'utf8');
    const block = router.slice(router.indexOf("path: 'servers/:id'"), router.indexOf("path: 'cms'"));
    const tabs = [...block.matchAll(/\{ path: '([a-z-]+)'/g)].map((m) => m[1]!);
    expect(tabs.length).toBeGreaterThan(1);
    const laid = new Set(demoRoutes());
    for (const tab of tabs) expect(laid.has(`servers/${DEMO_SERVERS[0]}/${tab}`), tab).toBe(true);
  });
});
