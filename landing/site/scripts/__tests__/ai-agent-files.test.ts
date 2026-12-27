/**
 * Страж машиночитаемой половины сайта: `agents.md`, `llms.txt` и промптов
 * кнопки «Скопировать для AI».
 *
 * ЗАЧЕМ. Эти три вещи связаны одним адресом. Промпт говорит агенту «инструкция
 * лежит там-то», кнопка кладёт промпт в буфер, а по адресу должен лежать файл.
 * Переезд на свой домен меняет `SITE.url` — и промпт с зашитым старым адресом
 * начинает отправлять чужого агента в никуда. Заметить это по сборке нельзя:
 * страница собирается, кнопка нажимается, буфер наполняется. Узнаёт об этом
 * первым человек, который вставил промпт в своего агента.
 *
 * Здесь же — бренд-правило проекта: про Freim Deploy нельзя писать «open
 * source» и «MIT». Установщик открыт, обновления подписаны, исходный код
 * закрыт; эти два файла читают машины и цитируют дословно, поэтому неверная
 * формулировка отсюда расходится дальше всего.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SITE } from '../../src/config/site';
import { AI_FILES, AI_PROMPTS } from '../../src/config/ai-prompts';

const ROOT = process.cwd();
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf-8');

const agents = read(`public${AI_FILES.agents}`);
const llms = read(`public${AI_FILES.llms}`);

describe('файлы для AI-агентов', () => {
  it('лежат в public/ и не пустые', () => {
    expect(agents.length).toBeGreaterThan(500);
    expect(llms.length).toBeGreaterThan(200);
  });

  it('оба промпта ведут агента на actual-адрес runbook’а', () => {
    const runbook = `${SITE.url}${AI_FILES.agents}`;
    for (const [locale, kinds] of Object.entries(AI_PROMPTS)) {
      for (const [kind, text] of Object.entries(kinds)) {
        expect(text, `промпт ${locale}/${kind} не содержит ${runbook}`).toContain(runbook);
      }
    }
  });

  it('llms.txt указывает на тот же хост, что SITE.url', () => {
    expect(llms).toContain(`${SITE.url}/`);
    const foreign = [...llms.matchAll(/\((https?:\/\/[^)]+)\)/g)]
      .map((m) => m[1])
      .filter((href) => !href.startsWith(SITE.url) && !href.startsWith(SITE.repo));
    expect(foreign, `чужие адреса в llms.txt: ${foreign.join(', ')}`).toEqual([]);
  });

  it('внутренние ссылки llms.txt существуют в сборке', () => {
    const own = [...llms.matchAll(/\((https?:\/\/[^)]+)\)/g)]
      .map((m) => m[1])
      .filter((href) => href.startsWith(`${SITE.url}/`))
      .map((href) => href.slice(SITE.url.length));

    const missing = own.filter((path) => {
      // Демо собирается отдельным шагом (scripts/build-demo.mjs) и в dist
      // обычного `npm run build` его нет — его наличие проверяет сам скрипт.
      if (path.startsWith('/demo/')) return false;
      const asFile = resolve(ROOT, `dist${path}`);
      const asRoute = resolve(ROOT, `dist${path}index.html`);
      return !existsSync(asFile) && !existsSync(asRoute);
    });
    expect(missing, `ссылки llms.txt никуда не ведут: ${missing.join(', ')}`).toEqual([]);
  });

  it('describes the public source license in both files', () => {
    expect(agents).toContain('MIT');
    expect(llms).toContain('MIT');
    expect(agents).not.toContain('Исходный код платформы закрыт');
    expect(llms).not.toContain('исходный код платформы закрыт');
  });
});
