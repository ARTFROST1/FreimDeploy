import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ru } from '../i18n';

/**
 * Обратная связь публикации (CMS-F18, живой прогон 2026-08-30).
 *
 * Владелец нажал «Опубликовать» и не понял, происходит ли что-нибудь: кнопка
 * никак не менялась, а исход сообщался мелкой серой строкой над ней. Отдельно
 * бесполезным оказался текст падения — «обратитесь к разработчику» не говорит
 * клиенту ни что стало с его правками, ни что делать.
 *
 * Drift-guard по исходнику: рендер-тестов у фронта портала нет (react не
 * установлен на этапе юнит-тестов CI — см. AGENTS.md), поэтому проводка
 * проверяется чтением файла, как в route-wiring.test.ts.
 */
const SRC = resolve(import.meta.dirname, '..');
const editor = readFileSync(join(SRC, 'Editor.tsx'), 'utf8');

describe('Editor — публикация видна в кнопке', () => {
  it('обе кнопки показывают спиннер и блокируются на время операции', () => {
    expect(editor).toMatch(/busy === 'saving' && <Loader2/);
    expect(editor).toMatch(/busy === 'publishing' && <Loader2/);
    expect(editor).toMatch(
      /disabled=\{dirty\.size === 0 \|\| idProblemKeys\.size > 0 \|\| busy !== null\}/,
    );
  });

  it('«публикуется» держится до конца СБОРКИ, а не до ответа на коммит', () => {
    // Снятие busy живёт в опросе статуса деплоя: если снять его сразу после
    // коммита, клиент увидит «готово», пока сайт ещё собирается.
    const poll = editor.slice(editor.indexOf('async function pollDeployStatus'));
    expect(poll.slice(0, 1500)).toMatch(/setBusy\(null\)/);
  });

  it('исход публикации раскрашен, а не теряется в сером тексте', () => {
    expect(editor).toMatch(/statusKind === 'success' && 'font-medium text-status-success'/);
    expect(editor).toMatch(/statusKind === 'error' && 'font-medium text-status-error'/);
  });
});

describe('текст упавшей сборки', () => {
  it('говорит клиенту главное: правки не потеряны', () => {
    const message = ru.buildFailed('failed');
    expect(message).toMatch(/сохранены и не потеряны/);
    expect(message).not.toMatch(/Обратитесь к разработчику/);
  });
});
