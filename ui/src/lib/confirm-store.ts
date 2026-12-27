/**
 * Императивные подтверждения панели: чистая половина (QA F-5).
 *
 * `window.confirm` блокирует поток и выглядит как алерт браузера, а не как
 * продукт. Заменить его на `<ConfirmDialog>` «по месту» удалось бы не везде:
 * `useRebuildDeploy` — хук, а хук ничего не рендерит; его четыре вызывающих
 * (шапка проекта, обзор, баннер env, консоль деплоя) деструктурируют
 * `{ rebuild, isPending }` и вешают `rebuild` на `onClick`. Поэтому диалог
 * живёт в одном общем хосте (`ui/src/components/confirm-dialog.tsx`), а сюда
 * вынесен весь стейт вокруг него — чтобы он тестировался без react и jsdom
 * (инвариант 5 карты docs/map/ui.md).
 */

export interface ConfirmRequest {
  title: string;
  description: string;
  /** Текст кнопки подтверждения; при `requireTyping` — ещё и то, что нужно набрать. */
  confirmText: string;
  /** По умолчанию false: набор текста — только для необратимого (см. ConfirmDialog). */
  requireTyping?: boolean;
}

export interface PendingConfirm extends ConfirmRequest {
  /**
   * Растущий номер заявки. Ответ адресуется по нему, поэтому «диалог закрылся»
   * от вытесненной заявки не гасит ту, что уже показана вместо неё.
   */
  id: number;
}

export interface ConfirmStore {
  subscribe(listener: () => void): () => void;
  /** Снимок для `useSyncExternalStore` — стабилен по ссылке между уведомлениями. */
  getSnapshot(): PendingConfirm | null;
  request(request: ConfirmRequest): Promise<boolean>;
  /** Ответ пользователя. Чужой/устаревший id — no-op. */
  settle(id: number, answer: boolean): void;
}

export function createConfirmStore(): ConfirmStore {
  const listeners = new Set<() => void>();
  let pending: PendingConfirm | null = null;
  let resolvePending: ((answer: boolean) => void) | null = null;
  let nextId = 1;

  const emit = () => {
    for (const listener of listeners) listener();
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getSnapshot() {
      return pending;
    },

    request(request) {
      return new Promise<boolean>((resolve) => {
        // Вытеснение: две заявки одновременно панель не показывает. Старая
        // отвечает `false` — «отмена = ничего не делать», единственный
        // безопасный ответ за пользователя.
        resolvePending?.(false);

        pending = { ...request, id: nextId++ };
        resolvePending = resolve;
        emit();
      });
    },

    settle(id, answer) {
      if (!pending || pending.id !== id) return;
      const resolve = resolvePending;
      pending = null;
      resolvePending = null;
      resolve?.(answer);
      emit();
    },
  };
}
