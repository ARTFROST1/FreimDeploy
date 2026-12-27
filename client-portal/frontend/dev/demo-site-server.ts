/**
 * Vite dev middleware, ТОЛЬКО для витринного режима (VITE_DEMO=1) — see
 * vite.config.ts. Живёт вне `src/` нарочно: `tsconfig.json`'s `include` —
 * только `src`, так что `pnpm typecheck` этот файл не видит, а `vite build`
 * никогда не вызывает `configureServer` (dev-only хук) — ни строчки отсюда
 * не попадает в обычную сборку.
 *
 * Зачем отдельный HTTP-сервер вместо `public/`-папки: Editor.tsx намеренно
 * отказывается рендерить iframe живого сайта, если его origin совпадает с
 * `window.location.origin` портала (`safeOrigin` — настоящая защита от
 * самовложения, не демо-условность). Портал крутится на `localhost:<port>`;
 * тот же vite dev-сервер отвечает и на `127.0.0.1:<port>` — с точки зрения
 * браузера это ДРУГОЙ origin, хотя порт и процесс те же. Этот миддлвар
 * различает их по заголовку `Host` и подменяет ответ фейковым «сайтом»
 * ТОЛЬКО когда обратились по 127.0.0.1 — запросы на localhost (сам портал)
 * проходят как обычно (return без обработки → `next()`).
 *
 * Бренд макета — вымышленная студия дизайна интерьеров «Северная студия»
 * (см. doc comment src/demo/fixtures.ts). Реального клиента с таким именем
 * нет — сайт существует только внутри VITE_DEMO=1.
 *
 * Так же отдаёт `/images/demo/*.svg` — сгенерированные на лету «фотографии»
 * интерьеров (плоская геометрическая композиция: стена/пол/окно со светом/
 * силуэт мебели, приглушённая палитра), не внешние URL и не файлы на диске:
 * превью проектов/разделов/команды выглядят живыми без единого сетевого
 * запроса.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Connect } from 'vite';
import { demoProjects, demoCategories, demoShowcase, demoTeam } from '../src/demo/fixtures';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FD_EDIT_JS = readFileSync(path.join(__dirname, 'fd-edit-demo.js'), 'utf8');

function escapeXml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!,
  );
}

function hashInt(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return h;
}

const IMAGE_SUFFIXES: Record<string, string> = {
  cover: 'обложка',
  s1: 'фото 1',
  s2: 'фото 2',
  g1: 'деталь 1',
  g2: 'деталь 2',
  g3: 'деталь 3',
};

/**
 * Человекочитаемая Кириллическая подпись для сгенерированной SVG-плашки, по
 * `name` из значения поля (`demoImage()` в fixtures.ts — сознательно БЕЗ
 * query-строки, см. её doc comment). Подпись сюда НЕ уезжает через query —
 * сервер сам смотрит, какому проекту/разделу/сотруднику принадлежит `name`
 * (общие фикстуры, тот же список, что видит портал) и берёт готовое
 * человеческое имя оттуда; без матча — просто наивно расслаговяривает `name`.
 */
function labelFor(name: string): string {
  const catMatch = name.match(/^cat-(.+)$/);
  if (catMatch) {
    const cat = demoCategories().find((c) => c.id === catMatch[1]);
    if (cat) return cat.name;
  }
  const teamMatch = name.match(/^team-\d+$/);
  if (teamMatch) {
    const member = demoTeam().find((m) => m.id === name);
    if (member) return `${member.name} — ${member.role}`;
  }
  const showcaseItem = demoShowcase().find((s) => s['id'] === name);
  if (showcaseItem && typeof showcaseItem['title'] === 'string') return showcaseItem['title'];
  const projectMatch = name.match(/^(.+)-(cover|s1|s2|g1|g2|g3)$/);
  if (projectMatch) {
    const proj = demoProjects().find((p) => p.slug === projectMatch[1]);
    if (proj) {
      const title = String(proj.frontmatter['title']);
      const suffix = IMAGE_SUFFIXES[projectMatch[2]!];
      return suffix ? `${title} — ${suffix}` : title;
    }
  }
  return name.replace(/-/g, ' ');
}

/** Приглушённые интерьерные палитры (тёплый беж / графит-вечер / олива /
 *  терракота) — четыре предопределённых комбинации, а не произвольный HSL,
 *  чтобы цвета оставались «фотографией», а не цветным плейсхолдером. */
const PALETTES = [
  { wall: '#e9ddc8', floor: '#c7b08c', dark: '#3d362b', light: '#fbf3df', accent: '#b98a5e' },
  { wall: '#3d413c', floor: '#262a25', dark: '#15170f', light: '#ddd0b3', accent: '#8a7350' },
  { wall: '#a3a476', floor: '#7d7f56', dark: '#2c2d1c', light: '#f2ead2', accent: '#c18a50' },
  { wall: '#d9a887', floor: '#b8815f', dark: '#3a2a1f', light: '#fbe4cd', accent: '#8f6a4f' },
] as const;

type Palette = (typeof PALETTES)[number];

const W = 640;
const H = 480;
const FLOOR_Y = 320;

function floorPlanks(p: Palette): string {
  let out = '';
  for (let i = 1; i < 8; i++) {
    const x = (W / 8) * i;
    out += `<line x1="${x}" y1="${FLOOR_Y}" x2="${x - 30}" y2="${H}" stroke="${p.dark}" stroke-width="1.5" opacity="0.12"/>`;
  }
  return out;
}

function scenePortrait(p: Palette): string {
  // Силуэт человека на ровном фоне — для карточек команды, не сцена интерьера.
  return `
  <rect x="0" y="0" width="${W}" height="${H}" fill="${p.wall}"/>
  <circle cx="${W / 2}" cy="${H / 2 - 6}" r="150" fill="${p.floor}" opacity="0.55"/>
  <path d="M${W / 2 - 150},${H} C${W / 2 - 150},${H - 150} ${W / 2 - 90},${H - 210} ${W / 2},${H - 210} C${W / 2 + 90},${H - 210} ${W / 2 + 150},${H - 150} ${W / 2 + 150},${H} Z" fill="${p.dark}"/>
  <circle cx="${W / 2}" cy="${H - 260}" r="72" fill="${p.dark}"/>`;
}

function sceneWindow(p: Palette): string {
  return `
  <rect x="180" y="40" width="280" height="220" fill="${p.light}"/>
  <rect x="180" y="40" width="280" height="220" fill="none" stroke="${p.dark}" stroke-width="7"/>
  <line x1="320" y1="40" x2="320" y2="260" stroke="${p.dark}" stroke-width="5"/>
  <line x1="180" y1="150" x2="460" y2="150" stroke="${p.dark}" stroke-width="5"/>
  <rect x="100" y="290" width="8" height="70" fill="${p.dark}"/>
  <ellipse cx="104" cy="286" rx="34" ry="20" fill="${p.accent}"/>
  <ellipse cx="80" cy="300" rx="26" ry="16" fill="${p.accent}" opacity="0.85"/>
  <ellipse cx="128" cy="300" rx="26" ry="16" fill="${p.accent}" opacity="0.85"/>`;
}

function sceneSofa(p: Palette): string {
  return `
  <ellipse cx="240" cy="336" rx="190" ry="18" fill="${p.dark}" opacity="0.15"/>
  <rect x="90" y="190" width="300" height="50" rx="14" fill="${p.dark}"/>
  <rect x="90" y="230" width="300" height="90" rx="18" fill="${p.dark}"/>
  <rect x="112" y="240" width="120" height="46" rx="10" fill="${p.accent}"/>
  <rect x="248" y="240" width="120" height="46" rx="10" fill="${p.accent}"/>
  <rect x="96" y="316" width="14" height="20" fill="${p.dark}"/>
  <rect x="370" y="316" width="14" height="20" fill="${p.dark}"/>
  <rect x="426" y="150" width="8" height="180" fill="${p.dark}"/>
  <path d="M400,150 L460,150 L446,110 L414,110 Z" fill="${p.light}" stroke="${p.dark}" stroke-width="3"/>`;
}

function sceneTable(p: Palette): string {
  return `
  <ellipse cx="320" cy="336" rx="200" ry="18" fill="${p.dark}" opacity="0.15"/>
  <ellipse cx="320" cy="288" rx="112" ry="30" fill="${p.dark}"/>
  <rect x="228" y="288" width="8" height="46" fill="${p.dark}"/>
  <rect x="404" y="288" width="8" height="46" fill="${p.dark}"/>
  <rect x="170" y="228" width="52" height="94" rx="20" fill="${p.dark}" opacity="0.9"/>
  <rect x="418" y="228" width="52" height="94" rx="20" fill="${p.dark}" opacity="0.9"/>
  <line x1="320" y1="0" x2="320" y2="140" stroke="${p.dark}" stroke-width="4"/>
  <circle cx="320" cy="152" r="26" fill="${p.light}" stroke="${p.dark}" stroke-width="3"/>`;
}

function sceneShelf(p: Palette): string {
  return `
  <ellipse cx="150" cy="336" rx="130" ry="16" fill="${p.dark}" opacity="0.15"/>
  <rect x="60" y="190" width="140" height="70" rx="16" fill="${p.dark}"/>
  <rect x="60" y="250" width="140" height="80" rx="20" fill="${p.dark}"/>
  <rect x="40" y="230" width="40" height="90" rx="14" fill="${p.dark}"/>
  <rect x="420" y="60" width="160" height="260" fill="none" stroke="${p.dark}" stroke-width="6"/>
  <line x1="420" y1="125" x2="580" y2="125" stroke="${p.dark}" stroke-width="4"/>
  <line x1="420" y1="190" x2="580" y2="190" stroke="${p.dark}" stroke-width="4"/>
  <line x1="420" y1="255" x2="580" y2="255" stroke="${p.dark}" stroke-width="4"/>
  <rect x="436" y="96" width="22" height="26" fill="${p.accent}"/>
  <circle cx="500" cy="106" r="14" fill="${p.light}"/>
  <rect x="540" y="90" width="16" height="34" fill="${p.accent}"/>
  <rect x="436" y="160" width="60" height="26" fill="${p.light}" opacity="0.8"/>
  <circle cx="550" cy="230" r="18" fill="${p.accent}"/>`;
}

const SCENES = [sceneWindow, sceneSofa, sceneTable, sceneShelf];

/** Детерминированная по имени файла геометрическая «фотография» интерьера —
 *  стена + пол + одна из четырёх композиций мебели, приглушённая палитра
 *  (см. `PALETTES`) — вместо цветной плашки-плейсхолдера. Тот же `name`
 *  всегда даёт ту же картинку, так что повторные запросы (ре-рендеры формы)
 *  не мерцают другим видом. Карточки команды (`team-N`) получают отдельную
 *  «портретную» композицию вместо сцены комнаты. */
function generateSvg(name: string): string {
  const label = labelFor(name);
  const h = hashInt(name);
  const palette = PALETTES[h % PALETTES.length]!;
  const isPortrait = /^team-\d+$/.test(name);
  const scene = isPortrait
    ? scenePortrait(palette)
    : `<rect x="0" y="0" width="${W}" height="${FLOOR_Y}" fill="${palette.wall}"/>
  <rect x="0" y="${FLOOR_Y}" width="${W}" height="${H - FLOOR_Y}" fill="${palette.floor}"/>
  ${floorPlanks(palette)}
  ${SCENES[Math.floor(h / PALETTES.length) % SCENES.length]!(palette)}`;
  const text = label.length > 44 ? `${label.slice(0, 41)}…` : label;
  const captionWidth = Math.min(W - 32, text.length * 7.4 + 28);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeXml(text)}">
  ${scene}
  <rect x="16" y="${H - 44}" width="${captionWidth}" height="28" rx="14" fill="${palette.dark}" fill-opacity="0.6"/>
  <text x="30" y="${H - 25}" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-size="13" font-weight="600" fill="#fff">${escapeXml(text)}</text>
</svg>`;
}

const PAGE_STYLE = `
  :root{color-scheme:light;font-family:system-ui,-apple-system,Segoe UI,sans-serif}
  *{box-sizing:border-box}
  body{margin:0;background:#f7f5f2;color:#1f2320}
  header{display:flex;align-items:center;gap:24px;padding:16px 32px;background:#241f1a;color:#fff}
  header a{color:#fff;text-decoration:none;font-size:14px;opacity:.85}
  header a:hover{opacity:1}
  .brand{font-weight:700;font-size:18px;margin-right:auto;letter-spacing:.01em}
  .phone{margin-left:auto;font-weight:600}
  main{max-width:1040px;margin:0 auto;padding:40px 24px 80px}
  .hero{padding:56px 24px;background:linear-gradient(135deg,#3a3229,#6b5c47);color:#fff;border-radius:16px;margin-bottom:48px}
  .badge{display:inline-block;background:rgba(255,255,255,.15);padding:4px 12px;border-radius:999px;font-size:13px;margin-bottom:16px}
  h1{font-size:34px;margin:0 0 12px}
  .subtitle{font-size:16px;opacity:.9;max-width:520px;line-height:1.5}
  .cta-row{margin-top:24px;display:flex;gap:12px}
  .btn{display:inline-block;padding:10px 20px;border-radius:8px;font-weight:600;font-size:14px;text-decoration:none}
  .btn-primary{background:#fff;color:#1f2320}
  .btn-secondary{background:transparent;border:1px solid rgba(255,255,255,.5);color:#fff}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:20px}
  .card{background:#fff;border-radius:12px;overflow:hidden;border:1px solid #e7e2da;text-decoration:none;color:inherit}
  .card img{width:100%;height:150px;object-fit:cover;display:block}
  .card .body{padding:12px 14px}
  .card .title{font-weight:600;font-size:14px;margin-bottom:4px}
  .card .price{font-size:13px;color:#6b5c47}
  h2{font-size:22px;margin:0 0 20px}
  section{margin-bottom:48px}
  footer{padding:28px 32px;background:#241f1a;color:rgba(255,255,255,.75);font-size:13px}
  .fd-demo-banner{background:#2563eb;color:#fff;font-size:12px;text-align:center;padding:6px}
`;

function layout(opts: { title: string; body: string; activeHref: string }): string {
  const nav = [
    ['/', 'Главная'],
    ['/about/', 'О студии'],
    ['/portfolio/', 'Портфолио'],
    ['/contacts/', 'Контакты'],
  ];
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeXml(opts.title)} — Северная студия (демо)</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<div class="fd-demo-banner">Демо-сайт Freim Deploy — статическая заглушка для превью в редакторе портала</div>
<header>
  <span class="brand">Северная студия</span>
  <nav style="display:flex;gap:20px">
    ${nav.map(([href, label]) => `<a href="${href}"${href === opts.activeHref ? ' style="opacity:1;text-decoration:underline"' : ''}>${label}</a>`).join('\n    ')}
  </nav>
  <span class="phone" data-cms="navigation::phone">+7 (495) 700-12-34</span>
</header>
<main>
${opts.body}
</main>
<footer>
  © 2026 <span data-cms="footer::copyrightSuffix">Северная студия. Дизайн интерьеров.</span>
</footer>
<script src="/fd-edit.js"></script>
</body>
</html>`;
}

function categoryPathOf(categoryId: unknown): string {
  const cats = demoCategories();
  const cat = cats.find((c) => c.id === categoryId);
  if (!cat) return '';
  return cat.parent ? `${cat.parent}/${cat.id}` : cat.id;
}

function homePage(): string {
  const projects = demoProjects()
    .filter((p) => p.frontmatter['draft'] !== true)
    .slice(0, 6);
  const cards = projects
    .map((p) => {
      const href = `/portfolio/${categoryPathOf(p.frontmatter['category'])}/${p.slug}/`;
      return `<a class="card" href="${href}">
        <img src="${p.frontmatter['image']}" alt="" loading="lazy" />
        <div class="body">
          <div class="title">${escapeXml(String(p.frontmatter['title']))}</div>
          <div class="price">${escapeXml(String(p.frontmatter['price'] ?? ''))}</div>
        </div>
      </a>`;
    })
    .join('\n');
  return layout({
    title: 'Главная',
    activeHref: '/',
    body: `
    <section class="hero">
      <span class="badge" data-cms="hero::badge">Дизайн интерьеров с 2015 года</span>
      <h1 data-cms="hero::title">Интерьеры, в которых хочется жить</h1>
      <p class="subtitle" data-cms="hero::subtitle">Продумываем планировку, свет и материалы — и сопровождаем ремонт от эскиза до расстановки мебели.</p>
      <div class="cta-row">
        <a class="btn btn-primary" href="/portfolio/" data-cms="hero::ctaPrimary">Смотреть портфолио</a>
        <a class="btn btn-secondary" href="/contacts/" data-cms="hero::ctaSecondary">Обсудить проект</a>
      </div>
    </section>
    <section>
      <h2>Последние проекты</h2>
      <div class="grid">${cards}</div>
    </section>`,
  });
}

function aboutPage(): string {
  return layout({
    title: 'О студии',
    activeHref: '/about/',
    body: `
    <section>
      <h1 data-cms="pages::about.heading.title">О Северной студии</h1>
      <p class="subtitle" style="color:#4a453e" data-cms="pages::about.heading.subtitle">Проектируем интерьеры, в которых удобно жить и работать.</p>
    </section>`,
  });
}

function contactsPage(): string {
  return layout({
    title: 'Контакты',
    activeHref: '/contacts/',
    body: `
    <section>
      <h1 data-cms="pages::contacts.heading.title">Контакты</h1>
      <p class="subtitle" style="color:#4a453e" data-cms="pages::contacts.heading.subtitle">Ответим на вопросы и предложим удобное время для встречи.</p>
      <p style="margin-top:24px;font-size:15px" data-cms="address::full">Москва, Проектируемый проезд, 4</p>
    </section>`,
  });
}

function portfolioIndexPage(): string {
  const cats = demoCategories();
  const projects = demoProjects().filter((p) => p.frontmatter['draft'] !== true);
  const cards = projects
    .map((p) => {
      const href = `/portfolio/${categoryPathOf(p.frontmatter['category'])}/${p.slug}/`;
      return `<a class="card" href="${href}">
        <img src="${p.frontmatter['image']}" alt="" loading="lazy" />
        <div class="body">
          <div class="title">${escapeXml(String(p.frontmatter['title']))}</div>
          <div class="price">${escapeXml(String(p.frontmatter['price'] ?? ''))}</div>
        </div>
      </a>`;
    })
    .join('\n');
  return layout({
    title: 'Портфолио',
    activeHref: '/portfolio/',
    body: `
    <section>
      <h1>Портфолио</h1>
      <p style="color:#4a453e;margin-bottom:24px">${cats
        .filter((c) => !c.parent)
        .map((c) => c.name)
        .join(' · ')}</p>
      <div class="grid">${cards}</div>
    </section>`,
  });
}

function projectPage(slug: string): string | null {
  const proj = demoProjects().find((p) => p.slug === slug);
  if (!proj) return null;
  return layout({
    title: String(proj.frontmatter['title']),
    activeHref: '/portfolio/',
    body: `
    <section>
      <a href="/portfolio/" style="font-size:13px;color:#6b5c47">← Назад в портфолио</a>
      <h1 style="margin-top:12px">${escapeXml(String(proj.frontmatter['title']))}</h1>
      <img src="${proj.frontmatter['image']}" alt="" style="width:100%;max-width:420px;border-radius:12px;margin:16px 0" />
      <p style="font-size:15px;max-width:520px">${escapeXml(String(proj.frontmatter['shortDescription']))}</p>
      <p style="font-weight:700;font-size:18px">${escapeXml(String(proj.frontmatter['price'] ?? ''))}</p>
      <p style="color:#6b5c47">${escapeXml(String(proj.frontmatter['specs'] ?? ''))} · ${escapeXml(String(proj.frontmatter['leadTime'] ?? ''))}</p>
    </section>`,
  });
}

function notFoundPage(): string {
  return layout({
    title: 'Страница не найдена',
    activeHref: '',
    body: '<h1>404 — страница не найдена</h1>',
  });
}

function send(res: Connect.HttpResponse, status: number, contentType: string, body: string) {
  res.statusCode = status;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

/** true — запрос пришёл на «сайтовый» хост (127.0.0.1), не на сам портал
 *  (localhost) — см. шапку файла. */
function isDemoSiteHost(host: string | undefined): boolean {
  return !!host && (host.startsWith('127.0.0.1:') || host === '127.0.0.1');
}

export function createDemoSiteMiddleware(): Connect.NextHandleFunction {
  return function demoSiteMiddleware(req, res, next) {
    const host = req.headers.host;
    const rawUrl = req.url ?? '/';
    let url: URL;
    try {
      url = new URL(rawUrl, 'http://demo-site.local');
    } catch {
      next();
      return;
    }

    // Сгенерированные картинки отдаются на ОБОИХ хостах — резолвятся из
    // `${siteUrl}${value}` (image-preview.ts), а `siteUrl` в демо указывает
    // на 127.0.0.1, но <img> в самом портале (ProductForm/MediaLanes) может
    // запросить их и напрямую по относительному пути в некоторых сценариях.
    if (url.pathname.startsWith('/images/demo/') && url.pathname.endsWith('.svg')) {
      const name = decodeURIComponent(url.pathname.slice('/images/demo/'.length, -'.svg'.length));
      send(res, 200, 'image/svg+xml; charset=utf-8', generateSvg(name));
      return;
    }

    if (!isDemoSiteHost(host)) {
      next();
      return;
    }

    if (url.pathname === '/fd-edit.js') {
      send(res, 200, 'application/javascript; charset=utf-8', FD_EDIT_JS);
      return;
    }

    if (url.pathname === '/' || url.pathname === '') {
      send(res, 200, 'text/html; charset=utf-8', homePage());
      return;
    }
    if (url.pathname === '/about/' || url.pathname === '/about') {
      send(res, 200, 'text/html; charset=utf-8', aboutPage());
      return;
    }
    if (url.pathname === '/contacts/' || url.pathname === '/contacts') {
      send(res, 200, 'text/html; charset=utf-8', contactsPage());
      return;
    }
    if (url.pathname === '/portfolio/' || url.pathname === '/portfolio') {
      send(res, 200, 'text/html; charset=utf-8', portfolioIndexPage());
      return;
    }
    if (url.pathname.startsWith('/portfolio/')) {
      const segments = url.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
      const slug = segments[segments.length - 1];
      const page = slug ? projectPage(slug) : null;
      if (page) {
        send(res, 200, 'text/html; charset=utf-8', page);
        return;
      }
    }

    send(res, 404, 'text/html; charset=utf-8', notFoundPage());
  };
}
