import { useEffect, useState } from 'react';
import { Outlet } from 'react-router';
import { Menu } from 'lucide-react';
import AuthGuard from './auth-guard';
import Sidebar from './sidebar';
import { CommandPalette } from './command-palette';
import GithubTokenBanner from './github-token-banner';
import { useSidebar } from '@/hooks/use-sidebar';
import { Button, cn } from '@fd/uikit';
import { t } from '@/i18n';

export default function AppLayout() {
  const sidebar = useSidebar();
  const [paletteOpen, setPaletteOpen] = useState(false);

  // ⌘K/Ctrl+K открывает command-палитру из любого места панели (§2.3).
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Пока оверлей навигации открыт, контент под ним не должен скроллиться:
  // иначе палец, промахнувшийся мимо панели, уезжает по контенту, который
  // визуально задвинут назад. Реальный скролл-контейнер панели — не
  // document.body (оболочка ниже — `h-screen overflow-hidden`, тело
  // страницы не скроллится никогда), а `<main className="overflow-auto">`,
  // так что блокировка вешается декларативно классом на него самого, а не
  // императивной правкой стиля body.
  const mobileOverlayOpen = sidebar.mode === 'mobile' && sidebar.isOpen;

  // Escape закрывает оверлей — та же идиома, что у диалогов uikit.
  useEffect(() => {
    if (!mobileOverlayOpen) return;
    function handleEscape(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      // Охранник: ⌘K/Ctrl+K (обработчик выше) безусловный и не смотрит на
      // сайдбар — с открытым мобильным оверлеем палитра открывается ПОВЕРХ
      // него. DismissableLayer радикса слушает Escape в capture-фазе и
      // делает onDismiss(), но stopPropagation() не зовёт — событие всё
      // равно доходит до этого bubble-обработчика на document, и одно
      // нажатие закрыло бы оба слоя разом. Верхний слой (палитра) заберёт
      // Escape себе, сайдбар ждёт следующего нажатия.
      if (paletteOpen) return;
      sidebar.close();
    }
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [mobileOverlayOpen, sidebar.close, paletteOpen]);

  return (
    <AuthGuard>
      <div className="flex h-screen overflow-hidden bg-background">
        {/* Desktop / Tablet: inline sidebar */}
        {sidebar.mode !== 'mobile' && (
          <Sidebar
            mode={sidebar.mode}
            isCollapsed={sidebar.isCollapsed}
            isOpen={false}
            onToggle={sidebar.toggle}
            onClose={sidebar.close}
            onOpenPalette={() => setPaletteOpen(true)}
          />
        )}

        {/* Mobile: overlay sidebar */}
        {mobileOverlayOpen && (
          // Без `flex` тут: как flex-item панель ширины `w-[78%]` резолвит
          // процент от auto-ширины родителя (сам flex посчитал бы её по
          // контенту кнопок — те самые ~140px вместо 78% экрана), блочный
          // потомок вместо этого занимает всю ширину контейнера, и процент
          // считается от неё правильно.
          <div className="fixed inset-0 z-40">
            {/* Контент под панелью уходит на задний план — так же, как в
                мобильных приложениях. Тап по нему закрывает панель. */}
            <div
              className="absolute inset-0 bg-black/50 backdrop-blur-sm transition-opacity duration-200"
              onClick={sidebar.close}
              aria-hidden="true"
            />
            {/* Sidebar panel. `pointer-events-none` на обёртке: без
                фиксированной ширины (см. комментарий выше) её блочный бокс
                занимает весь экран, и без этого он перехватывал бы тап по
                бэкдропу справа от видимой панели — сама панель возвращает
                события себе через `pointer-events-auto`. */}
            <div className="relative z-50 animate-in slide-in-from-left pointer-events-none duration-200">
              <Sidebar
                mode="mobile"
                isCollapsed={false}
                isOpen={true}
                onToggle={sidebar.toggle}
                onClose={sidebar.close}
                onOpenPalette={() => setPaletteOpen(true)}
              />
            </div>
          </div>
        )}

        <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />

        <div className="flex flex-1 flex-col overflow-hidden">
          {/* Mobile top bar */}
          {sidebar.mode === 'mobile' && (
            <div className="flex h-14 shrink-0 items-center border-b border-border px-4 pt-[env(safe-area-inset-top)]">
              <Button
                variant="ghost"
                size="icon"
                onClick={sidebar.toggle}
                className="h-[var(--fd-control-h)] w-[var(--fd-control-h)] text-muted-foreground hover:text-foreground"
                aria-label={t('componentsAppLayoutOpenMenu')}
              >
                <Menu className="h-5 w-5" />
              </Button>
            </div>
          )}

          <main className={cn('flex-1', mobileOverlayOpen ? 'overflow-hidden' : 'overflow-auto')}>
            <GithubTokenBanner />
            <div className="mx-auto max-w-[1280px] px-4 py-6 lg:px-6">
              <Outlet />
            </div>
          </main>
        </div>
      </div>
    </AuthGuard>
  );
}
