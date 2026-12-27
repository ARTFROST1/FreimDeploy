import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';

import { entryChunkSizeGuard } from './vite-plugin-entry-size-guard';

/**
 * Базовый путь сборки. По умолчанию `/` — на своём сервере панель всегда
 * обслуживается с корня своего поддомена, и релизный тарбол собирается
 * именно так. Переопределяется ровно для одной сборки: витрины на лендинге,
 * которая лежит подпутём (`VITE_BASE=/FreimDeploy/demo/`). Вместе с базой
 * обязан ехать `basename` роутера — он читает `import.meta.env.BASE_URL`
 * из этого же значения (ui/src/router.tsx).
 */
const BASE = process.env.VITE_BASE || '/';

export default defineConfig({
  base: BASE,
  plugins: [react(), tailwindcss(), entryChunkSizeGuard()],
  /**
   * Растры знака берутся ПРЯМО из `assets/brand/` — единственного источника
   * бренда в репозитории — вместо копии в `ui/public/`: копия рано или поздно
   * разъезжается с оригиналом, и никто этого не замечает.
   *
   * Всё, что лежит в `publicDir`, vite кладёт в `ui/dist` как есть, теми же
   * именами. Это важно: `build/assemble.sh` копирует `ui/dist` целиком и
   * менять его нельзя, а иконки должны доехать до тарбола. Хешированные имена
   * из `dist/assets/` тут не годятся — на них ссылается `index.html` строкой.
   */
  publicDir: path.resolve(__dirname, '../assets/brand'),
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    rollupOptions: {
      output: {
        /**
         * Ручные группы поверх автоматического дробления по маршрутам.
         *
         * `vendor-react` — каркас, который нужен любому экрану и почти не
         * меняется между релизами: отдельным чанком он переживает
         * `frostdeploy update` в кэше браузера, а не перекачивается вместе с
         * кодом панели. `clsx`/`tailwind-merge` — сюда же, и не потому, что
         * они каркас: без явной группировки rollup сам решает, куда физически
         * положить эти два крошечных модуля, и при найденной ревью §2.2
         * сборке клал их ВНУТРЬ чанка `charts` (они нужны и `cn()` из
         * `@fd/uikit`, и `chart.tsx`) — а входной чанк, которому `cn()` нужен
         * на каждом экране, оттуда их статически импортировал. Итог: заход
         * на `/login` тянул recharts ради двух функций объединения классов.
         * Явная группировка разрывает эту случайную склейку.
         *
         * `charts` — recharts со своим деревом d3. Нужен ровно одному
         * компоненту (`components/metric-card.tsx`), а до волны ехал на
         * экран логина вместе со всем остальным.
         */
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined;
          if (/[\\/]node_modules[\\/](recharts|d3-|victory-)/.test(id)) return 'charts';
          if (
            /[\\/]node_modules[\\/](react|react-dom|react-router|scheduler|clsx|tailwind-merge)[\\/]/.test(
              id,
            )
          ) {
            return 'vendor-react';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:9000',
        changeOrigin: true,
      },
    },
  },
});
