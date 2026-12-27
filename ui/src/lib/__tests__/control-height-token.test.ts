import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Замок на тач-цели. До волны Button был h-9 (36 px), size="sm" — h-8
 * (32 px, 87 использований в панели), Input — h-9. Норма для пальца 44 px,
 * её не достигал ни один примитив.
 *
 * Разведение по `pointer: coarse`, а НЕ по ширине экрана: ширина не
 * говорит о том, чем человек тыкает. Планшет в ландшафте и складные —
 * широкий экран при вводе пальцем, и `md:`-брейкпоинт оставил бы их с
 * мелкими целями. Этот тест держит именно медиа-признак: подмена его на
 * брейкпоинт — регрессия, которую иначе никто не заметит.
 */
const REPO = resolve(import.meta.dirname, '../../../..');
const UIKIT = resolve(REPO, 'packages/ui/src');
const TOKENS = readFileSync(resolve(UIKIT, 'styles/tokens.css'), 'utf8');
const BUTTON = readFileSync(resolve(UIKIT, 'components/ui/button.tsx'), 'utf8');
const INPUT = readFileSync(resolve(UIKIT, 'components/ui/input.tsx'), 'utf8');

describe('токен высоты контрола', () => {
  it('токены объявлены', () => {
    expect(TOKENS).toContain('--fd-control-h');
    expect(TOKENS).toContain('--fd-control-sm-h');
    expect(TOKENS).toContain('--fd-control-lg-h');
  });

  it('разведение идёт по pointer: coarse, а не по ширине экрана', () => {
    expect(TOKENS).toMatch(/@media\s*\(\s*pointer\s*:\s*coarse\s*\)/);
  });

  it('на таче ни один вариант не проваливается под 44 px', () => {
    const coarse = TOKENS.slice(TOKENS.search(/@media\s*\(\s*pointer\s*:\s*coarse\s*\)/));
    for (const token of ['--fd-control-h', '--fd-control-sm-h', '--fd-control-lg-h']) {
      const match = coarse.match(new RegExp(`${token}:\\s*([\\d.]+)rem`));
      expect(match, `${token} не задан под pointer: coarse`).not.toBeNull();
      expect(Number(match![1]) * 16).toBeGreaterThanOrEqual(44);
    }
  });

  it('Button читает токен, а не зашитую высоту', () => {
    expect(BUTTON).toContain('var(--fd-control-h)');
    expect(BUTTON).not.toMatch(/'h-9 px-4/);
    expect(BUTTON).not.toMatch(/'h-8 rounded-md/);
  });

  it('Input читает токен', () => {
    expect(INPUT).toContain('var(--fd-control-h)');
    expect(INPUT).not.toContain('h-9 w-full');
  });
});
