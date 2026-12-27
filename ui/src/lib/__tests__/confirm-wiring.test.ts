import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

import { ru } from '../../i18n';

/**
 * Drift-guard'ы вместо рендер-тестов: `ui/vitest.config.ts` не поднимает jsdom
 * и включает только `*.test.ts` (инвариант 5 карты docs/map/ui.md), поэтому
 * `.tsx` читается как текст — тот же приём, что у фронта портала
 * (`client-portal/frontend/src/__tests__/collections-filter.test.ts`).
 */
const SRC = resolve(import.meta.dirname, '../..');

function read(rel: string): string {
  return readFileSync(join(SRC, rel), 'utf8');
}

/** Комментарии не в счёт: в них `window.confirm` упоминается как то, что убрали. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : walk(full);
    return /\.tsx?$/.test(e.name) ? [full] : [];
  });
}

describe('QA F-5: подтверждения — диалог панели, а не window.confirm', () => {
  it('нативного confirm() в панели не осталось', () => {
    const offenders = walk(SRC).filter((f) =>
      /\bwindow\.confirm\s*\(/.test(stripComments(readFileSync(f, 'utf8'))),
    );
    expect(offenders).toEqual([]);
  });

  it('отмена деплоя спрашивает через confirmAction и сохраняет русский текст', () => {
    // `stripComments` обязателен: волна 5 унесла заголовок в словарь, а в
    // комментарии рядом он ЦИТИРУЕТСЯ как то, что было до QA F-5, — без
    // очистки тест зеленел бы на комментарии, то есть врал бы.
    const src = stripComments(read('pages/deploy-console.tsx'));
    expect(src).toContain("import { confirmAction } from '@/components/confirm-dialog'");
    expect(src).toContain('await confirmAction(');
    expect(src).toContain("t('projectsConsoleCancelTitle')");
    expect(ru.projectsConsoleCancelTitle).toBe('Отменить деплой?');
  });

  it('пересборка спрашивает через confirmAction', () => {
    const src = read('hooks/use-rebuild-deploy.ts');
    expect(src).toContain("import { confirmAction } from '@/components/confirm-dialog'");
    expect(src).toContain('const confirmed = await confirmAction(');
    // Отмена = ничего не делать: ранний выход остался ранним выходом.
    expect(src).toContain('if (!confirmed) return;');
  });

  /**
   * ROADMAP §3.24c. `useState` + смонтированный `<ConfirmDialog>` — это две
   * сущности там, где нужен один вопрос: состояние держит либо голое
   * «открыт/закрыт», либо АРГУМЕНТ действия (какой sha откатить, какого клиента
   * отозвать), и его приходится гасить в `onSuccess`/`onError` мутации, связывая
   * решение пользователя с жизненным циклом запроса. `confirmAction` оставляет
   * аргумент в замыкании обработчика.
   *
   * По месту диалог остаётся ровно там, где императивная форма не подходит:
   * у `project-settings.tsx` он одна из ДВУХ веток удаления (вторая — свой
   * `<Dialog>` с согласием на снос базы и паролем, инвариант 13), у
   * `backups.tsx` — с индикатором выполнения внутри диалога. Список закрытый:
   * новое подтверждение по умолчанию императивное.
   */
  it('подтверждение по месту осталось только там, где императивное не подходит', () => {
    const inPlace = walk(SRC)
      .filter((f) => /<ConfirmDialog[\s>]/.test(stripComments(readFileSync(f, 'utf8'))))
      .map((f) => f.slice(SRC.length + 1))
      .sort();
    expect(inPlace).toEqual([
      // хост императивной обёртки — он и рисует общий диалог
      'components/confirm-dialog.tsx',
      'pages/backups.tsx',
      'pages/project-settings.tsx',
    ]);
  });

  it('переведённые страницы спрашивают через confirmAction', () => {
    for (const page of [
      'pages/project-overview.tsx',
      'pages/project-domain.tsx',
      'pages/service-detail.tsx',
      'pages/server-settings.tsx',
      'pages/cms.tsx',
    ]) {
      const src = read(page);
      expect(src, page).toContain("import { confirmAction } from '@/components/confirm-dialog'");
      expect(src, page).toContain('await confirmAction(');
    }
  });

  it('необратимое по-прежнему требует набрать текст', () => {
    // `requireTyping` у `confirmAction` по умолчанию ВЫКЛЮЧЕН (в отличие от
    // самого компонента) — перевод на него молча снял бы защиту с удаления.
    expect(read('pages/service-detail.tsx')).toContain('requireTyping: true');
    expect(read('pages/server-settings.tsx')).toContain('requireTyping: true');
  });

  it('confirm-dialog экспортирует и компонент, и императивную обёртку', () => {
    const src = read('components/confirm-dialog.tsx');
    expect(src).toContain('export function ConfirmDialog(');
    expect(src).toContain('export function confirmAction(');
    // Обёртка обязана переиспользовать тот же компонент, а не рисовать свой.
    expect(src).toContain('<ConfirmDialog');
  });
});

describe('QA F-1: форма настроек проекта не затирается рефетчем', () => {
  const src = read('pages/project-settings.tsx');

  it('засев формы идёт через shouldSeedProjectForm', () => {
    expect(src).toContain("from '@/lib/project-settings-form'");
    expect(src).toContain('shouldSeedProjectForm(');
    expect(src).toContain('projectFormFields(');
  });

  it('в эффекте нет безусловного setAutoDeploy(project.autoDeploy)', () => {
    expect(src).not.toContain('setAutoDeploy(project.autoDeploy)');
  });

  it('несохранённый автодеплой подсвечен — владелец видит, что «Сохранить» ещё нужен', () => {
    expect(src).toContain('isAutoDeployDirty(');
  });
});
