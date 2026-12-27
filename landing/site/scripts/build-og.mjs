/**
 * Собирает обложки для соцсетей — `public/og/og-home.jpg` (и `-en`).
 *
 * ЗАЧЕМ СКРИПТ, А НЕ КАРТИНКА ИЗ РЕДАКТОРА. Обложка повторяет первый экран:
 * тот же шрифт, тот же тон бумаги, тот же заголовок. Нарисованная руками копия
 * разъедется с сайтом на первой же правке заголовка — здесь текст берётся из
 * того же контента, что и страница.
 *
 * ЗАЧЕМ ВООБЩЕ. В `SEO.home` стояла `/og/og-home.jpg`, которой в `public/`
 * никогда не было: ссылка на сайт показывалась в соцсетях и мессенджерах без
 * картинки вовсе. Заглушка стартера (`og-default.jpg`) — пустой тёмный
 * градиент без единого слова, то есть чуть лучше пустоты и хуже, чем ничего не
 * обещать.
 *
 * Запуск — руками при правке заголовка: `node scripts/build-og.mjs`.
 * В сборку не встроен намеренно: тянуть headless-браузер в каждый `npm run
 * build` ради картинки, которая меняется раз в квартал, — плохая сделка.
 * Результат коммитится.
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FONTS = resolve(SITE_ROOT, 'src/assets/fonts');

const dataUrl = (file) =>
  `data:font/woff2;base64,${readFileSync(resolve(FONTS, file)).toString('base64')}`;

/** Знак берётся из единственного источника бренда, а не рисуется заново:
 *  чужой логотип на карточке в ленте выглядит как чужой сайт. Файл собирает
 *  `npm run build:icons` из мастера `design/logo-master.svg`. */
const MARK = readFileSync(resolve(SITE_ROOT, 'src/assets/brand/logo-dark.svg'), 'utf-8')
  .replace(/\swidth="[^"]*"/, '')
  .replace(/\sheight="[^"]*"/, '');

/** Токены — те же значения, что в `@theme` (src/styles/global.css). */
const T = {
  paper: '#f4f4f2',
  ink: '#111110',
  muted: '#5c5c58',
  line: '#dcdcd8',
};

const CARDS = [
  {
    out: 'og-home.jpg',
    title: 'Все сайты клиентов<br>в одной панели.<br>Без Docker.',
    facts: ['Debian 12+ / Ubuntu 22.04+', 'от 1 ГБ RAM', 'HTTPS автоматически'],
  },
  {
    out: 'og-home-en.jpg',
    title: 'Every client site<br>in one panel.<br>No Docker.',
    facts: ['Debian 12+ / Ubuntu 22.04+', 'from 1 GB RAM', 'HTTPS out of the box'],
  },
  // Обложка по умолчанию — для страниц без своей (правовые документы). Без
  // маркетингового заголовка: «Все сайты клиентов в одной панели» под ссылкой
  // на политику конфиденциальности выглядело бы как подмена.
  {
    out: 'og-default.jpg',
    title: 'Freim&nbsp;Deploy',
    facts: ['self-hosted деплой на ваш VPS', 'без Docker'],
    plain: true,
  },
];

function html({ title, facts, plain = false }) {
  return `<!doctype html><meta charset="utf-8"><style>
    @font-face { font-family: Onest; src: url('${dataUrl('Onest-400-800-cyrillic.woff2')}') format('woff2');
      font-weight: 400 800; unicode-range: U+0400-04FF; }
    @font-face { font-family: Onest; src: url('${dataUrl('Onest-400-800-latin.woff2')}') format('woff2');
      font-weight: 400 800; }
    @font-face { font-family: Plex; src: url('${dataUrl('IBMPlexMono-500-cyrillic.woff2')}') format('woff2');
      font-weight: 500; unicode-range: U+0400-04FF; }
    @font-face { font-family: Plex; src: url('${dataUrl('IBMPlexMono-500-latin.woff2')}') format('woff2');
      font-weight: 500; }
    * { margin: 0; box-sizing: border-box; }
    body { width: 1200px; height: 630px; background: ${T.paper}; color: ${T.ink};
      font-family: Onest, system-ui, sans-serif; padding: 64px 72px;
      display: flex; flex-direction: column; justify-content: space-between; }
    .brand { display: flex; align-items: center; gap: 14px; font-weight: 700; font-size: 27px;
      letter-spacing: -0.02em; }
    .brand svg { width: 38px; height: 34px; display: block; }
    h1 { font-size: 78px; line-height: 1.04; font-weight: 800; letter-spacing: -0.035em; }
    .facts { display: flex; gap: 28px; align-items: center; padding-top: 26px;
      border-top: 1px solid ${T.line}; font-family: Plex, monospace; font-weight: 500;
      font-size: 21px; color: ${T.muted}; }
    .facts span + span::before { content: '·'; margin-right: 28px; color: ${T.line}; }
  </style>
  <div class="brand">
    ${MARK}
    ${plain ? '' : 'Freim Deploy'}
  </div>
  <h1>${title}</h1>
  <div class="facts">${facts.map((f) => `<span>${f}</span>`).join('')}</div>`;
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });

for (const card of CARDS) {
  await page.setContent(html(card), { waitUntil: 'networkidle' });
  const shot = await page.screenshot({ type: 'jpeg', quality: 92 });
  const target = resolve(SITE_ROOT, 'public/og', card.out);
  writeFileSync(target, shot);
  console.log(`og: ${card.out} (${(shot.length / 1024).toFixed(0)} КБ)`);
}

await browser.close();
