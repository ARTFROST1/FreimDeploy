// @vitest-environment jsdom
/**
 * Регрессия на ПОВЕДЕНИЕ AiPromptButton.astro — split-кнопки «Скопировать
 * для AI»: копирование в один клик, выбор варианта из меню, Escape с
 * возвратом фокуса, клик вне, стрелки вверх/вниз.
 *
 * ЗАЧЕМ ИМЕННО ЭТО. Кнопка — главное действие первого экрана после демо, и
 * ломается она молча: разметка на месте, кнопка нажимается, а в буфере пусто
 * или лежит не тот из двух промптов. Ни сборка, ни `astro check` такого не
 * видят, а посетитель узнаёт об этом уже в чужом агенте.
 *
 * Приём тот же, что в dropdown-boot.test.ts: гоняем НАСТОЯЩИЙ `<script>`
 * компонента (вытащен из .astro) в jsdom, импорты вырезаются и инжектятся
 * параметрами — промпты настоящие из config/ai-prompts.ts, а буфер подменён
 * (в jsdom `navigator.clipboard` нет вовсе).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { AI_PROMPTS } from '../../../config/ai-prompts';

const COMPONENT = join(process.cwd(), 'src/components/ui/AiPromptButton.astro');

/** Буфер обмена теста: сюда складывается то, что компонент «скопировал». */
const clipboard = { text: '' };
const copyText = vi.fn(async (text: string) => {
  clipboard.text = text;
});
/** Настоящая flashCopied слишком завязана на таймеры — здесь достаточно
 *  проверить, что подтверждение адресовано ГЛАВНОЙ кнопке группы. */
const flashCopied = vi.fn((btn: HTMLElement, _idle: string, done: string) => {
  btn.textContent = done;
  btn.setAttribute('data-done', '');
});

function readScript(): string {
  const src = readFileSync(COMPONENT, 'utf8');
  const match = src.match(/<script>([\s\S]*?)<\/script>/);
  if (!match) throw new Error('в AiPromptButton.astro не найден <script>');
  const withoutImports = match[1].replace(/^\s*import .*$/gm, '');
  return ts.transpileModule(withoutImports, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext },
  }).outputText;
}

let booted = false;
function bootOnce() {
  if (booted) return;
  booted = true;
  const fn = new Function(
    'window',
    'document',
    'AI_PROMPTS',
    'copyText',
    'flashCopied',
    readScript(),
  );
  fn(window, document, AI_PROMPTS, copyText, flashCopied);
}

/** Разметка — как её рендерит компонент (без scoped-атрибутов Astro). */
const FIXTURE = `
  <div class="split" data-ai-split data-align="end">
    <button type="button" class="btn btn-outline split__main"
            data-ai-copy="terminal" data-label-idle="Скопировать для AI" data-label-done="Скопировано">
      Скопировать для AI
    </button>
    <button type="button" class="btn btn-outline split__more"
            aria-haspopup="menu" aria-expanded="false" aria-controls="ai-test" data-ai-toggle>
      <span class="sr-only">Другие варианты</span>
    </button>
    <div class="split__menu" id="ai-test" role="menu" hidden data-ai-menu>
      <button type="button" role="menuitem" class="split__item" data-ai-copy="chat">Для чата</button>
      <button type="button" role="menuitem" class="split__item" data-ai-copy="terminal">Для терминала</button>
      <a role="menuitem" class="split__item" href="/agents.md" download>agents.md</a>
    </div>
  </div>
  <button id="outside" type="button">вне меню</button>
`;

const main = () => document.querySelector<HTMLButtonElement>('.split__main')!;
const toggle = () => document.querySelector<HTMLButtonElement>('[data-ai-toggle]')!;
const menu = () => document.querySelector<HTMLElement>('[data-ai-menu]')!;
const items = () => Array.from(document.querySelectorAll<HTMLElement>('.split__item'));

/** Клики обрабатываются асинхронно (внутри await copyText) — даём микротаскам
 *  прокрутиться, иначе проверка обгоняет обработчик. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  bootOnce();
  // Скрипт выбирает язык промпта по `documentElement.lang` — так же, как на
  // странице. В jsdom он пустой, поэтому выставляем явно.
  document.documentElement.lang = 'ru';
  document.dispatchEvent(new Event('astro:before-swap'));
  document.body.innerHTML = FIXTURE;
  clipboard.text = '';
  copyText.mockClear();
  flashCopied.mockClear();
});

describe('AiPromptButton — главное действие', () => {
  it('клик по главной кнопке кладёт в буфер терминальный промпт', async () => {
    main().click();
    await settled();

    expect(clipboard.text).toBe(AI_PROMPTS.ru.terminal);
    expect(main().getAttribute('data-done')).toBe('');
    expect(main().textContent).toBe('Скопировано');
  });

  it('меню при этом не открывается — действие в один клик', async () => {
    main().click();
    await settled();

    expect(menu().hidden).toBe(true);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
  });
});

describe('AiPromptButton — меню вариантов', () => {
  it('стрелка открывает меню и уводит фокус на первый пункт', () => {
    toggle().click();

    expect(menu().hidden).toBe(false);
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(items()[0]);
  });

  it('пункт кладёт СВОЙ промпт, закрывает меню и подтверждает на главной кнопке', async () => {
    toggle().click();
    items()[0].click();
    await settled();

    expect(clipboard.text).toBe(AI_PROMPTS.ru.chat);
    expect(clipboard.text).not.toBe(AI_PROMPTS.ru.terminal);
    expect(menu().hidden).toBe(true);
    // Подтверждение показывает главная кнопка: пункт меню в этот момент уже скрыт.
    expect(main().getAttribute('data-done')).toBe('');
  });

  it('Escape закрывает меню и возвращает фокус на стрелку', () => {
    toggle().click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    expect(menu().hidden).toBe(true);
    expect(document.activeElement).toBe(toggle());
  });

  it('клик вне закрывает меню', () => {
    toggle().click();
    document.getElementById('outside')!.click();

    expect(menu().hidden).toBe(true);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
  });

  it('стрелки вверх/вниз ходят по пунктам по кругу', () => {
    toggle().click();
    const list = items();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(list[1]);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(document.activeElement).toBe(list[0]);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(document.activeElement).toBe(list[list.length - 1]);
  });
});
