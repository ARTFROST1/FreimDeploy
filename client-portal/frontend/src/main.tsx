import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initTheme } from '@fd/uikit';
import { App } from './App';
import './tw.css';
import './catalog.css';

// Спека §5: портал по умолчанию светлый (в отличие от панели — initTheme('dark')
// в ui/src/main.tsx). UI-редизайн, поставка 3 таск 4: styles.css удалён —
// его последний остаток (body reset) переехал в tw.css (@layer base); всё
// остальное портал уже несёт на Tailwind + @fd/uikit. catalog.css — намеренное
// исключение (DnD-геометрия медиа-полос, см. его шапку).
initTheme('light');

/**
 * Витринный режим (VITE_DEMO=1, docs/map/portal.md «demo-режим») — подмена
 * `window.fetch` ДО первого рендера, чтобы `App`'s самый первый `checkAuth()`
 * уже попал в фейковый роутер (src/demo/install.ts), а не в сеть/прокси
 * `:9100`. Динамический import внутри `if` — при обычном запуске (без
 * VITE_DEMO) этот код даже не резолвится бандлером, `src/demo/**` не
 * попадает в прод-сборку.
 */
async function boot() {
  if (import.meta.env.VITE_DEMO === '1') {
    const { installDemoMode } = await import('./demo/install');
    installDemoMode();
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void boot();
