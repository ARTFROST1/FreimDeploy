import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

import { ru } from '../../i18n';

/**
 * Drift-guard'ы вместо рендер-тестов: `ui/vitest.config.ts` не поднимает jsdom
 * и включает только `*.test.ts` (инвариант 5 карты docs/map/ui.md), поэтому
 * `.tsx` читается как текст — тот же приём, что в `confirm-wiring.test.ts`.
 */
const SRC = resolve(import.meta.dirname, '../..');

function read(rel: string): string {
  return readFileSync(join(SRC, rel), 'utf8');
}

/** Комментарии не в счёт: в них старое поведение описано как то, что убрали. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function count(src: string, needle: string): number {
  return src.split(needle).length - 1;
}

describe('F-14: в шапке проекта одна кнопка деплоя, а не две', () => {
  const src = stripComments(read('components/project-layout.tsx'));

  it('«Пересобрать» больше не отдельная кнопка шапки', () => {
    expect(src).not.toMatch(/Пересобрать\s*<\/Button>/);
  });

  it('кнопка ровно одна и называется «Задеплоить последний»', () => {
    // Волна 5 унесла подпись в словарь, поэтому в разметке считается КЛЮЧ, а
    // текст сверяется отдельно: без второй половины «перевод» строки в
    // словаре прошёл бы мимо этого замка.
    expect(count(src, "t('componentsProjectDeployLatest')")).toBe(1);
    expect(ru.componentsProjectDeployLatest).toBe('Задеплоить последний');
    expect(count(src, '<Button')).toBe(1);
  });

  it('решение «деплой или пересборка» принимает общий хелпер, а не сама разметка', () => {
    expect(src).toContain("from '@/lib/deploy-latest'");
    expect(src).toContain('deployLatestAction(');
  });

  it('ветка «пересобрать всё равно» идёт через существующий хук с диалогом', () => {
    expect(src).toContain('useRebuildDeploy(');
    expect(src).toContain('REBUILD_SAME_COMMIT_CONFIRM');
  });

  it('последний коммит берётся из уже существующего ключа кэша ["commits", id]', () => {
    // Новый роут ради этого не нужен: список коммитов панель уже грузит,
    // а `currentSha` приходит с проектом.
    expect(src).toContain("queryKey: ['commits', id]");
    expect(src).toContain('shouldRetryCommits');
  });
});

describe('F-14: карточка «Продакшн» решает так же, как шапка', () => {
  const src = stripComments(read('pages/project-overview.tsx'));

  it('та же функция, а не вторая копия правила', () => {
    expect(src).toContain("from '@/lib/deploy-latest'");
    expect(src).toContain('deployLatestAction(');
  });

  it('на обзоре нет второй кнопки того же деплоя', () => {
    const header = stripComments(read('components/project-layout.tsx'));
    expect(header).toContain('useTriggerDeploy()');
    expect(src).not.toContain("t('projectsOverviewDeployButton')");
    expect(src).not.toContain('deployLatestMutation');
  });

  it('коммиты грузятся ровно одним запросом на страницу — под общим ключом', () => {
    expect(src).toContain("queryKey: ['commits', id]");
    expect(count(src, 'queryFn: () => fetchCommits(')).toBe(1);
    // Ретрай-правило общее с шапкой: разные опции на одном ключе кэша —
    // заявка на расхождение поведения.
    expect(src).toContain('retry: shouldRetryCommits');
  });
});

describe('ROADMAP §3.25: тумблер автодеплоя на странице проекта', () => {
  const src = stripComments(read('pages/project-overview.tsx'));

  it('тумблер показывает СОХРАНЁННОЕ значение, а не локальный черновик (QA F-1)', () => {
    expect(src).toContain('checked={project.autoDeploy}');
    // Локальный useState + засев из ответа — ровно та схема, на которой
    // тумблер расходился с базой; здесь его быть не должно.
    expect(src).not.toContain('setAutoDeploy(');
    expect(src).not.toMatch(/useState\([^)]*autoDeploy/);
  });

  it('переключение сразу пишется в базу через updateProject', () => {
    expect(src).toContain('updateProject(');
    expect(src).toContain('autoDeploy:');
  });

  it('текст рядом с тумблером собирает общий хелпер', () => {
    expect(src).toContain("from '@/lib/auto-deploy'");
    expect(src).toContain('summarizeAutoDeploy(');
  });

  it('покрытие GitHub App читается из уже существующего /github-status', () => {
    expect(src).toContain("queryKey: ['github-status']");
    expect(src).toContain('fetchGithubStatus');
  });
});
