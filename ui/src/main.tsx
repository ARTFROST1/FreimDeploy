import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initTheme, useTheme, Toaster } from '@fd/uikit';
import './styles/globals.css';
import App from './app';

initTheme('dark');

// Тонкая обёртка, а не прямой рендер `<Toaster>` в корне: тосты должны
// следовать за темой из `useTheme()` (localStorage `fd-theme` > app-default),
// а не быть зашитыми на `dark` — иначе светлая тема получает тёмные тосты
// (I1, финальное ревью поставки 3).
function Root() {
  const { resolvedTheme } = useTheme();
  return (
    <>
      <App />
      <Toaster theme={resolvedTheme} position="top-right" richColors />
    </>
  );
}

/**
 * Витринный (demo) режим: `VITE_DEMO=1 pnpm dev:ui` подменяет `window.fetch`
 * (и `EventSource`) ДО первого рендера, так что панель открывается без
 * сервера, БД и логина — все страницы кликаются на фикстурах
 * (`ui/src/demo/`). Динамический импорт внутри `if`, а не статический —
 * когда флаг не выставлен (обычная разработка и прод-сборка), модуль демо
 * даже не запрашивается, и Vite не тянет его в основной чанк.
 */
async function bootstrap() {
  if (import.meta.env.VITE_DEMO === '1') {
    const { installDemo } = await import('./demo/install');
    const { mountDemoBanner } = await import('./demo/banner');
    installDemo();
    mountDemoBanner();
  }

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <Root />
    </StrictMode>,
  );
}

void bootstrap();
