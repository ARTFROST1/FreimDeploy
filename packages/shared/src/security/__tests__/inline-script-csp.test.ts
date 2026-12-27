import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inlineScriptHashes } from '../inline-script-csp.js';

function withHtml(html: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'csp-'));
  const file = join(dir, 'index.html');
  writeFileSync(file, html, 'utf8');
  return file;
}

/**
 * DOM-F4. Панель и портал отдают ровно один inline-скрипт — тот, что ставит
 * тему до первой отрисовки, — и обе объявляют `script-src 'self'`. Браузер
 * такой скрипт не выполняет: `'self'` про файлы, а не про встроенный код.
 * Скрипт против вспышки темы не работал ни разу, а единственный след этого
 * лежал в консоли браузера.
 */
describe('inlineScriptHashes', () => {
  /**
   * Оракул из живого браузера, а не из наших же рассуждений.
   *
   * 2026-09-05 боевая панель отдала этот HTML, и Chrome в тексте отказа НАЗВАЛ
   * хэш, который снял бы запрет. Ниже — дословный текст того скрипта и
   * дословный хэш из консоли. Пара записана фикстурой, а не читается из
   * репозитория: скрипт менять можно (хэш ведь вычисляется), а вот разойтись
   * с браузером в способе счёта — нельзя, и именно это здесь заперто. Разойдись
   * формула — дефект вернулся бы так же молча, как появился.
   */
  const LIVE_THEME_SCRIPT =
    "\n      (function () {\n        try {\n          var stored = window.localStorage.getItem('fd-theme');\n          var theme = stored === 'dark' || stored === 'light' || stored === 'system' ? stored : 'dark';\n          var dark =\n            theme === 'system'\n              ? window.matchMedia('(prefers-color-scheme: dark)').matches\n              : theme === 'dark';\n          document.documentElement.classList.toggle('dark', dark);\n        } catch (e) {\n          document.documentElement.classList.add('dark');\n        }\n      })();\n    ";
  const CHROME_DEMANDED = "'sha256-8EpqmvWh6UuZbwc94jYQv+ng4LemiyPYPmhWUG1bzAQ='";

  it('считает хэш ровно так же, как его посчитал Chrome', () => {
    const file = withHtml(`<html><head><script>${LIVE_THEME_SCRIPT}</script></head></html>`);
    expect(inlineScriptHashes(file)).toEqual([CHROME_DEMANDED]);
  });

  it('берёт ТЕКСТ дословно — пробелы и переводы строк входят в хэш', () => {
    const a = inlineScriptHashes(withHtml('<script>var x=1;</script>'));
    const b = inlineScriptHashes(withHtml('<script> var x=1; </script>'));
    expect(a[0]).not.toBe(b[0]);
    // И оба — настоящие sha256 своего текста, а не что-то похожее.
    expect(a[0]).toBe(
      `'sha256-${createHash('sha256').update('var x=1;', 'utf8').digest('base64')}'`,
    );
  });

  it('подключённый файлом скрипт не хэшируется — он и так покрыт "self"', () => {
    const file = withHtml(
      '<script type="module" crossorigin src="/assets/index.js"></script>' +
        '<script>var inline=1;</script>',
    );
    expect(inlineScriptHashes(file)).toHaveLength(1);
  });

  it('атрибуты у inline-тега не мешают', () => {
    const file = withHtml('<script type="text/javascript">var x=1;</script>');
    expect(inlineScriptHashes(file)).toHaveLength(1);
  });

  it('несколько inline-скриптов — несколько хэшей, в порядке файла', () => {
    const file = withHtml('<script>var a=1;</script><script>var b=2;</script>');
    const hashes = inlineScriptHashes(file);
    expect(hashes).toHaveLength(2);
    expect(hashes[0]).not.toBe(hashes[1]);
  });

  it('пустой тег хэшировать нечего', () => {
    expect(inlineScriptHashes(withHtml('<script></script>'))).toEqual([]);
  });

  /**
   * Форма источника CSP, а не голый base64: значение уезжает прямо в
   * `script-src`, и кавычки — часть синтаксиса. Без них директива невалидна, а
   * непонятный источник браузер молча игнорирует — то есть дефект вернулся бы,
   * не подав признаков.
   */
  it('отдаёт готовый источник CSP, в кавычках', () => {
    const [source] = inlineScriptHashes(withHtml('<script>var x=1;</script>'));
    expect(source).toMatch(/^'sha256-[A-Za-z0-9+/]+=*'$/);
  });

  it('файла нет — пустой список, а не падение', () => {
    expect(inlineScriptHashes('/nope/does-not-exist/index.html')).toEqual([]);
  });
});
