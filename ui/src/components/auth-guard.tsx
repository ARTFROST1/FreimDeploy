import { useState, useEffect, type ReactNode } from 'react';
import { Navigate } from 'react-router';
import { routePath } from '@/lib/base-path';
import { t } from '@/i18n';

interface AuthGuardProps {
  children: ReactNode;
}

export default function AuthGuard({ children }: AuthGuardProps) {
  const [state, setState] = useState<
    'loading' | 'authenticated' | 'unauthenticated' | 'needs-setup'
  >('loading');

  useEffect(() => {
    async function check() {
      try {
        /**
         * Обе проверки стартуют вместе. Раньше `auth/check` ждал ответа
         * `setup-status`, хотя от него не зависит — два последовательных
         * round trip перед первым осмысленным кадром.
         *
         * `allSettled`, а не `all`: отказ ЛЮБОГО из двух запросов не должен
         * ронять весь гейт в `catch` — прежний код обрабатывал такой случай
         * как `unauthenticated`, и это поведение сохраняется ниже.
         *
         * Расхождение: раньше reject у setup-status летел во внешний catch
         * и давал unauthenticated — разлогинивал владельца с валидной сессией
         * из-за сбоя постороннего запроса. Теперь setupSettled === 'rejected'
         * просто пропускает блок needs-setup, и исход доигрывается по auth/check.
         * Опасный сценарий («первый запуск уводит на логин, которого ещё нет»)
         * закрыт независимо: при незавершённой установке auth/check отвечает 403
         * с флагом setupRequired, и ветка needs-setup срабатывает по нему.
         */
        const [setupSettled, authSettled] = await Promise.allSettled([
          fetch('/api/settings/setup-status', { credentials: 'include' }),
          fetch('/api/auth/check', { credentials: 'include' }),
        ]);

        // Порядок ветвления прежний: незавершённая установка важнее
        // отсутствия сессии — иначе первый запуск уводил бы на логин,
        // которого ещё не существует.
        if (setupSettled.status === 'fulfilled' && setupSettled.value.ok) {
          const setupData = await setupSettled.value.json();
          if (setupData.success && !setupData.data.completed) {
            setState('needs-setup');
            return;
          }
        }

        if (authSettled.status === 'rejected') {
          setState('unauthenticated');
          return;
        }

        const authRes = authSettled.value;
        if (authRes.ok) {
          setState('authenticated');
          return;
        }

        // Сервер может сигналить о необходимости установки и отсюда.
        try {
          const authData = await authRes.json();
          if (authData.setupRequired) {
            setState('needs-setup');
            return;
          }
        } catch {
          // ignore parse errors
        }
        setState('unauthenticated');
      } catch {
        setState('unauthenticated');
      }
    }
    check();
  }, []);

  if (state === 'loading') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-muted-foreground border-t-foreground" />
          <p className="text-sm text-muted-foreground">{t('commonLoading')}</p>
        </div>
      </div>
    );
  }

  if (state === 'needs-setup') {
    // Клиентский переход роутером, не window.location.href: `/setup` —
    // верхнеуровневый маршрут (router.tsx), приложение уже поднято, полная
    // перезагрузка тут не нужна (см. base-path.ts про принудительные
    // редиректы холодного старта). `to` — путь ВНУТРИ роутера, без базы:
    // `basename` в router.tsx подставляет её сам.
    return <Navigate to="/setup" replace />;
  }

  if (state === 'unauthenticated') {
    // Тот же приём, что и выше: переход роутером вместо перезагрузки.
    const returnUrl = routePath() + window.location.search;
    const to = returnUrl !== '/' ? `/login?returnTo=${encodeURIComponent(returnUrl)}` : '/login';
    return <Navigate to={to} replace />;
  }

  return <>{children}</>;
}
