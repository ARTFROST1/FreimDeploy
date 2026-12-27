import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * Витринный (demo) режим портала — `VITE_DEMO=1 pnpm ... dev`. Регистрирует
 * dev/demo-site-server.ts's middleware (фейковый «сайт» на 127.0.0.1 +
 * сгенерированные превью-картинки), см. его шапку за тем, зачем это вообще
 * нужен отдельный HTTP-хэндлер, а не просто файлы в `public/`.
 *
 * `apply: 'serve'` + сам `configureServer` вызывается ТОЛЬКО dev-сервером —
 * `vite build` этот хук никогда не запускает, так что ни строчки демо-кода
 * не попадает в обычную сборку (`pnpm --filter @fd/client-portal-frontend
 * run build`). Динамический `import()` внутри плагина — чтобы обычный `vite
 * build`/CI без VITE_DEMO даже не резолвил `dev/demo-site-server.ts`.
 */
function demoModePlugin(): Plugin {
  return {
    name: 'fd-demo-site',
    apply: 'serve',
    async configureServer(server) {
      if (process.env.VITE_DEMO !== '1') return;
      const { createDemoSiteMiddleware } = await import('./dev/demo-site-server.ts');
      server.middlewares.use(createDemoSiteMiddleware());
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), demoModePlugin()],
  server: {
    port: 5174,
    proxy: { '/api': 'http://localhost:9100' },
    // Демо-режим адресует свой фейковый «сайт» через 127.0.0.1 (см.
    // dev/demo-site-server.ts) — на некоторых машинах голый `vite dev`
    // слушает ТОЛЬКО резолв `localhost` (тут это `::1`, IPv6-only), и
    // 127.0.0.1 тогда получает connection refused. `'::'` — dual-stack:
    // тот же сокет принимает и IPv6 (`localhost`/`::1`), и IPv4
    // (`127.0.0.1`) подключения. Только для демо — обычный `pnpm dev` не
    // меняет поведение ни на йоту.
    ...(process.env.VITE_DEMO === '1' ? { host: '::' } : {}),
  },
});
