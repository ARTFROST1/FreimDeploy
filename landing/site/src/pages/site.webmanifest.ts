/**
 * Веб-манифест сайта.
 *
 * ПОЧЕМУ ЭНДПОИНТ, А НЕ ФАЙЛ В `public/`. Манифест состоит из путей, а сайт
 * живёт на подпути (`/FreimDeploy/`). Статический файл этого не знает: пути в
 * нём пишутся руками от корня — и все до одной иконки отдают 404. Проверить
 * это глазами нельзя, манифест читает только браузер и молча; в стартере он
 * так и лежал — с именем «Brand Name» и ссылками на `/icons/icon-192.png`,
 * которых в `public/` не было никогда.
 *
 * Здесь пути строит `url()` — та же функция, что и во всей разметке, — а имя,
 * описание и цвета приезжают из единственных источников (`SITE`, токены
 * `@theme`). Расхождение с базой ловит `scripts/__tests__/base-path.test.ts`.
 */
import type { APIRoute } from 'astro';
import { SITE } from '../config/site';
import { url } from '../lib/url';

export const prerender = true;

/** Цвета — те же значения, что в `@theme` (src/styles/global.css). */
const PAPER = '#f4f4f2';

export const GET: APIRoute = () =>
  new Response(
    `${JSON.stringify(
      {
        name: SITE.name,
        short_name: SITE.name,
        description: SITE.description,
        start_url: url('/'),
        scope: url('/'),
        display: 'standalone',
        background_color: PAPER,
        theme_color: PAPER,
        // Иконки собирает `npm run build:icons` из `design/logo-master.svg`.
        // `maskable` — отдельный файл с 28% поля: Android обрезает иконку по
        // своей форме, и знак без запаса по краям теряет углы.
        icons: [
          { src: url('/favicon.svg'), sizes: 'any', type: 'image/svg+xml' },
          { src: url('/icons/icon-192.png'), sizes: '192x192', type: 'image/png' },
          { src: url('/icons/icon-512.png'), sizes: '512x512', type: 'image/png' },
          {
            src: url('/icons/icon-maskable-512.png'),
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      null,
      2,
    )}\n`,
    { headers: { 'content-type': 'application/manifest+json; charset=utf-8' } },
  );
