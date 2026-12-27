import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Замок проводки гейта первого запуска (дизайн-спека 2026-09-06, §5) —
 * drift-guard, читающий `.tsx` ТЕКСТОМ по образцу
 * `screenshot-preview-wiring.test.ts`: `ui/vitest.config.ts` не поднимает
 * jsdom (инвариант 5 карты `docs/map/ui.md`), отрендерить роутер и дашборд
 * здесь нечем.
 *
 * Ровно два маршрута обёрнуты `<FirstRunGate>` — `/` (index) и
 * `projects/new`, а не весь `AppLayout`: владелец, чей DNS сломан, обязан
 * доходить до настроек/серверов, чтобы поправить домен. Если завтра кто-то
 * обернёт третий маршрут или снимет обёртку с одного из двух — счётчик
 * изменится и тест покраснеет.
 */

const REPO = resolve(import.meta.dirname, '../../../..');
const ROUTER = resolve(REPO, 'ui/src/router.tsx');
const DASHBOARD = resolve(REPO, 'ui/src/pages/dashboard.tsx');
const WELCOME_GITHUB = resolve(REPO, 'ui/src/pages/welcome-github.tsx');

const routerSrc = readFileSync(ROUTER, 'utf8');
const dashboardSrc = readFileSync(DASHBOARD, 'utf8');
const welcomeGithubSrc = readFileSync(WELCOME_GITHUB, 'utf8');

describe('гейт первого запуска: проводка в router.tsx (§5)', () => {
  it('файлы прочитаны и не пусты — иначе замок зелёный по недосмотру', () => {
    expect(routerSrc.length).toBeGreaterThan(1000);
    expect(dashboardSrc.length).toBeGreaterThan(1000);
  });

  it('<FirstRunGate> встречается ровно два раза — index и projects/new', () => {
    expect((routerSrc.match(/<FirstRunGate>/g) ?? []).length).toBe(2);
  });

  it('гейт импортирован из components/first-run-gate', () => {
    expect(routerSrc).toMatch(/from '\.\/components\/first-run-gate'/);
  });
});

describe('баннер онбординга GitHub на дашборде: показывается только при dismissed (§5)', () => {
  it("проверяет состояние 'dismissed', а не просто наличие статуса", () => {
    expect(dashboardSrc).toContain("onboarding === 'dismissed'");
  });

  // Живой прогон 07.09.2026 (v0.19.0): при `dismissed` + установленном App
  // баннер утверждал «GitHub не подключён» на панели, которая видела 74
  // репозитория. Состояние лечится само, но текст не имеет права врать и до
  // лечения — установка есть установка.
  it('не показывается, когда приложение объективно установлено', () => {
    expect(dashboardSrc).toMatch(/!githubAppStatus\.installed/);
  });

  it('баннер закрыт правом manage_settings — не всем видно приглашение', () => {
    expect(dashboardSrc).toMatch(/can\(user,\s*'manage_settings'\)/);
  });

  it('ссылка баннера ведёт на /welcome/github', () => {
    expect(dashboardSrc).toMatch(/<Link to="\/welcome\/github">/);
  });

  it('подписи — через словарь, не русским текстом в разметке', () => {
    expect(dashboardSrc).toMatch(/t\('onboardingBannerTitle'\)/);
    expect(dashboardSrc).toMatch(/t\('onboardingBannerLead'\)/);
    expect(dashboardSrc).toMatch(/t\('onboardingBannerAction'\)/);
  });
});

/**
 * Финальное ревью (task-6), CRITICAL-1: `laterMutation.onSuccess` в
 * `welcome-github.tsx` раньше делал голый `navigate('/')` без обновления
 * кэша `['github-app-status']` — `FirstRunGate` читает тот же кэш с
 * глобальным `staleTime: 30_000` (ui/src/app.tsx) и до 30 секунд подряд
 * видел старый `pending`, уводя владельца обратно на `/welcome/github` сразу
 * после «Позже». Замок читает файл текстом (тот же приём, что выше) и не
 * различает, где именно стоит вызов, — падает, если оба вызова из onSuccess
 * пропадут вовсе.
 */
describe('welcome-github: «Позже» инвалидирует кэш статуса (CRITICAL-1)', () => {
  it('рядом с laterMutation есть и setQueryData, и invalidateQueries по github-app-status', () => {
    const laterMutationIdx = welcomeGithubSrc.indexOf('laterMutation = useMutation');
    expect(laterMutationIdx).toBeGreaterThan(-1);
    const laterMutationBlock = welcomeGithubSrc.slice(laterMutationIdx, laterMutationIdx + 1400);
    expect(laterMutationBlock).toMatch(/queryClient\.setQueryData\(\s*\['github-app-status'\]/);
    expect(laterMutationBlock).toMatch(
      /queryClient\.invalidateQueries\(\{\s*queryKey:\s*\['github-app-status'\]/,
    );
  });
});

/**
 * Финальное ревью (task-6), CRITICAL-2 (б): аппрув установки может прийти
 * вебхуком `installation.created`, минуя браузер целиком — экран увидит
 * `appState === 'installed'` без единого захода на `/install-callback`, а
 * сервер продолжит считать онбординг `pending` (переводить его в `done`
 * умел только тот колбэк). Спека §8.4 требует перевод по СОСТОЯНИЮ, не по
 * URL, поэтому ветка `connected` должна сама закрыть онбординг — один раз,
 * не на каждый рендер.
 */
describe('welcome-github: самоисцеление онбординга в ветке connected (CRITICAL-2 б)', () => {
  it('есть guard от повторного срабатывания (ref) рядом с проверкой installed && НЕ done', () => {
    expect(welcomeGithubSrc).toMatch(/selfHealedRef/);
    // Живой прогон 07.09.2026: было `=== 'pending'`, и состояние `dismissed`
    // не лечилось никогда — экран писал «GitHub подключён», а дашборд рядом
    // «GitHub не подключён». Условие обязано покрывать ОБА не-`done`
    // состояния, поэтому замок требует именно `!== 'done'`.
    expect(welcomeGithubSrc).toMatch(
      /appState === 'installed'[\s\S]{0,80}status\?\.onboarding !== 'done'/,
    );
  });

  it('«Проверить снова» тоже лечит из любого не-done состояния, а не только из pending', () => {
    expect(welcomeGithubSrc).toMatch(/fresh\.installed && fresh\.onboarding !== 'done'/);
  });

  it('самоисцеление действительно шлёт github_onboarding: done', () => {
    expect(welcomeGithubSrc).toMatch(/updateSettings\(\{\s*github_onboarding:\s*'done'\s*\}\)/);
  });
});
