/**
 * Плашка витрины: честная подпись «это демо» поверх настоящего интерфейса.
 *
 * ЗАЧЕМ. В демо-режиме панель выглядит и ведёт себя как боевая: кнопки
 * нажимаются, деплой «идёт», тосты появляются. Без явной подписи посетитель
 * решит, что подключил свой сервер, и будет ждать от кнопок последствий,
 * которых не будет. Предохранитель нужен не для безопасности (сети здесь нет
 * вовсе), а для честности.
 *
 * ПОЧЕМУ СНИЗУ, А НЕ СВЕРХУ. У панели фиксированный сайдбар от самого верха
 * экрана и страницы в `min-h-screen`. Полоса сверху либо оказалась бы под
 * сайдбаром, либо потребовала бы сдвинуть весь макет — то есть менять боевой
 * интерфейс ради витрины. Нижняя полоса ничего не двигает и одинаково видна
 * на любой странице.
 *
 * ПОЧЕМУ НЕ REACT. Модуль не должен ничего знать о дереве приложения и
 * монтируется до первого рендера, вместе с подменой `fetch`. Обычный DOM
 * гарантирует, что витрина не попадёт в боевую сборку через общий компонент.
 */
import { appPath, basePath, routePath } from '@/lib/base-path';

const BAR_ID = 'fd-demo-bar';
const HINTS_KEY = 'fdDemo.hintsHidden';

/**
 * Три сценария, ради которых витрину вообще открывают. Показываются только на
 * дашборде — то есть ровно на входе, где посетитель ещё не знает, что здесь
 * можно потрогать. Ушёл на любую страницу — подсказки не мешают; вернулся —
 * снова на месте, если не скрыл их сам.
 *
 * Ссылки обычные, с полной перезагрузкой: витрина живёт в памяти вкладки, и
 * переход по ссылке заодно возвращает её в исходное состояние — то же, что
 * делает кнопка «Сбросить данные».
 */
const HINTS: { href: string; text: string }[] = [
  { href: '/projects/landing/deploys', text: 'Запустите деплой и смотрите живой лог' },
  { href: '/projects/shop/deploys', text: 'Откатитесь на прошлый релиз' },
  { href: '/cms', text: 'Посмотрите, как клиент получает доступ к своему сайту' },
];

function hintsHidden(): boolean {
  try {
    return sessionStorage.getItem(HINTS_KEY) === '1';
  } catch {
    return false; // приватный режим — подсказки просто не запоминают отказ
  }
}

/** Адрес лендинга — на уровень выше базы демо (`/FreimDeploy/demo/` → `/FreimDeploy/`). */
function siteHref(): string {
  return new URL('..', window.location.origin + basePath()).pathname;
}

export function mountDemoBanner(): void {
  if (document.getElementById(BAR_ID)) return;

  const style = document.createElement('style');
  style.textContent = `
    #${BAR_ID} {
      position: fixed; inset: auto 0 0 0; z-index: 2147483000;
      display: flex; flex-wrap: wrap; align-items: center; justify-content: center;
      gap: 8px 18px; padding: 9px 16px;
      background: #101012; color: rgba(255,255,255,.86);
      border-top: 1px solid rgba(255,255,255,.14);
      font: 500 13px/1.4 ui-sans-serif, system-ui, sans-serif;
    }
    #${BAR_ID} b { color: #fff; font-weight: 700; }
    #${BAR_ID} span { color: rgba(255,255,255,.6); font-weight: 400; }
    #${BAR_ID} a, #${BAR_ID} button {
      appearance: none; cursor: pointer;
      padding: 4px 12px; border-radius: 999px;
      border: 1px solid rgba(255,255,255,.24); background: transparent;
      color: inherit; font: inherit; text-decoration: none;
    }
    #${BAR_ID} a:hover, #${BAR_ID} button:hover { background: rgba(255,255,255,.1); }
    #${BAR_ID}-hints {
      position: fixed; inset: auto 0 46px 0; z-index: 2147482999;
      display: flex; flex-wrap: wrap; align-items: center; justify-content: center;
      gap: 8px 10px; padding: 10px 16px;
      background: #17171a; border-top: 1px solid rgba(255,255,255,.08);
      font: 500 13px/1.4 ui-sans-serif, system-ui, sans-serif;
    }
    #${BAR_ID}-hints b { color: rgba(255,255,255,.55); font-weight: 500; margin-right: 4px; }
    #${BAR_ID}-hints a {
      padding: 5px 12px; border-radius: 999px; text-decoration: none;
      border: 1px solid rgba(255,255,255,.2); color: rgba(255,255,255,.9);
    }
    #${BAR_ID}-hints a:hover { background: rgba(255,255,255,.12); }
    #${BAR_ID}-hints button {
      appearance: none; border: 0; background: transparent; cursor: pointer;
      color: rgba(255,255,255,.45); font: inherit; padding: 5px 6px;
    }
    #${BAR_ID}-hints button:hover { color: rgba(255,255,255,.8); }
    /* Полоса перекрыла бы последнюю строку страницы — отдаём ей место.
       На дашборде над ней ещё и подсказки, поэтому места нужно больше. */
    body { padding-bottom: 46px; }
    body[data-demo-hints] { padding-bottom: 96px; }
  `;
  document.head.appendChild(style);

  const bar = document.createElement('div');
  bar.id = BAR_ID;
  bar.setAttribute('role', 'status');

  // Разметка собирается узлами, а не `innerHTML`: строка здесь своя и
  // безопасная, но в этом репозитории строковая сборка DOM запрещена как
  // класс приёма — исключение «здесь-то можно» рано или поздно копируют
  // туда, где в строке окажется чужой текст.
  const text = document.createElement('div');
  const strong = document.createElement('b');
  strong.textContent = 'Демо.';
  const rest = document.createElement('span');
  rest.textContent =
    ' Данные вымышленные, сервера за ними нет. Изменения живут до перезагрузки страницы.';
  text.append(strong, rest);

  // «Сбросить» — обычная перезагрузка: фикстуры живут в памяти модуля, и
  // свежий импорт возвращает их в исходное состояние. Отдельного механизма
  // отката нет намеренно — он был бы вторым источником правды о том, каким
  // демо бывает при открытии.
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.textContent = 'Сбросить данные';
  reset.addEventListener('click', () => window.location.reload());

  const back = document.createElement('a');
  back.href = siteHref();
  back.textContent = 'Вернуться на сайт';

  bar.append(text, reset, back);
  document.body.appendChild(bar);

  mountHints();
}

/** Подсказки — только на дашборде и только пока их не скрыли. */
function mountHints(): void {
  if (routePath() !== '/' || hintsHidden()) return;

  const row = document.createElement('div');
  row.id = `${BAR_ID}-hints`;

  const lead = document.createElement('b');
  lead.textContent = 'С чего начать:';
  row.appendChild(lead);

  for (const hint of HINTS) {
    const link = document.createElement('a');
    link.href = appPath(hint.href);
    link.textContent = hint.text;
    row.appendChild(link);
  }

  const hide = document.createElement('button');
  hide.type = 'button';
  hide.textContent = 'Скрыть';
  hide.addEventListener('click', () => {
    row.remove();
    document.body.removeAttribute('data-demo-hints');
    try {
      sessionStorage.setItem(HINTS_KEY, '1');
    } catch {
      /* приватный режим — подсказки вернутся на следующей загрузке */
    }
  });
  row.appendChild(hide);

  document.body.appendChild(row);
  document.body.setAttribute('data-demo-hints', '');
}
