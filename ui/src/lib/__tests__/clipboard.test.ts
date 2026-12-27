import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';

import { copyToClipboard, copyFeedback } from '../clipboard';

const SRC = resolve(import.meta.dirname, '../..');

/**
 * `ui/vitest.config.ts` не поднимает jsdom (инвариант 5), поэтому `document`
 * здесь нет — ровно то состояние, в котором `copyByExecCommand` обязан честно
 * ответить «не смог», а не бросить.
 */
function withNavigator(clipboard: unknown): void {
  vi.stubGlobal('navigator', clipboard === undefined ? {} : { clipboard });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('copyToClipboard', () => {
  it('пользуется Clipboard API, когда он есть', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    withNavigator({ writeText });
    await expect(copyToClipboard('ghp_secret')).resolves.toBe('copied');
    expect(writeText).toHaveBeenCalledWith('ghp_secret');
  });

  it('нет Clipboard API (plain HTTP) — не бросает, а честно отвечает', async () => {
    // Ровно дефект §6.20б: `navigator.clipboard` в незащищённом контексте
    // отсутствует, и `void navigator.clipboard.writeText(...)` бросал
    // TypeError, который никто не ловил, — а тост «Скопировано» рисовался
    // следующей строкой безусловно.
    withNavigator(undefined);
    await expect(copyToClipboard('203.0.113.5')).resolves.toBe('unavailable');
  });

  it('отказ Clipboard API (нет разрешения) тоже не роняет кнопку', async () => {
    withNavigator({ writeText: vi.fn().mockRejectedValue(new Error('NotAllowedError')) });
    await expect(copyToClipboard('203.0.113.5')).resolves.toBe('unavailable');
  });
});

describe('copyFeedback', () => {
  it('успех — короткий тост без значения', () => {
    expect(copyFeedback('copied', 'ghp_secret')).toEqual({ tone: 'success', title: 'Скопировано' });
  });

  it('отказ НАЗЫВАЕТ значение — иначе копировать нечего', () => {
    const feedback = copyFeedback('unavailable', '203.0.113.5');
    expect(feedback.tone).toBe('warning');
    expect(feedback.title).toContain('вручную');
    expect(feedback.description).toBe('203.0.113.5');
  });
});

/**
 * Drift-guard: `.tsx` читается как текст (инвариант 5). Прямой
 * `navigator.clipboard.writeText` в странице — это снова кнопка, которая молча
 * не сработает по plain HTTP.
 */
function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : walk(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe('§6.20б: копирование идёт через общий путь', () => {
  /**
   * Исключений больше НЕТ. Два файла (`database-card.tsx`, `backups.tsx`) в
   * момент исходной правки принадлежали параллельным сессиям волны, поэтому
   * стояли поимённым списком; с остатком §6.20б они переведены, и список
   * снят — пустой allowlist здесь не формальность, а то, ради чего страж и
   * заведён.
   */
  it('прямых вызовов Clipboard API в страницах не осталось', () => {
    const offenders = walk(SRC)
      .filter((f) => !f.endsWith('lib/clipboard.ts'))
      .filter((f) => /navigator\.clipboard\.writeText\s*\(/.test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(SRC.length + 1));
    expect(offenders).toEqual([]);
  });
});
