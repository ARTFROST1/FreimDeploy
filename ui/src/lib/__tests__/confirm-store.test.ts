import { describe, it, expect, vi } from 'vitest';

import { createConfirmStore } from '@/lib/confirm-store';

const REQ = { title: 'Отменить деплой?', description: 'Шаги остановятся', confirmText: 'Отменить' };

describe('createConfirmStore', () => {
  it('запрос кладёт заявку в снимок и будит подписчиков', () => {
    const store = createConfirmStore();
    const listener = vi.fn();
    store.subscribe(listener);

    expect(store.getSnapshot()).toBeNull();
    void store.request(REQ);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toMatchObject(REQ);
  });

  it('снимок стабилен между уведомлениями (useSyncExternalStore зациклится иначе)', () => {
    const store = createConfirmStore();
    void store.request(REQ);
    expect(store.getSnapshot()).toBe(store.getSnapshot());
  });

  it('подтверждение резолвит промис в true и чистит снимок', async () => {
    const store = createConfirmStore();
    const answer = store.request(REQ);
    store.settle(store.getSnapshot()!.id, true);

    await expect(answer).resolves.toBe(true);
    expect(store.getSnapshot()).toBeNull();
  });

  it('отказ резолвит в false — «отмена = ничего не делать», а не исключение', async () => {
    const store = createConfirmStore();
    const answer = store.request(REQ);
    store.settle(store.getSnapshot()!.id, false);

    await expect(answer).resolves.toBe(false);
    expect(store.getSnapshot()).toBeNull();
  });

  it('повторный settle того же id — no-op, промис уже разрешён', async () => {
    const store = createConfirmStore();
    const answer = store.request(REQ);
    const { id } = store.getSnapshot()!;
    store.settle(id, true);
    store.settle(id, false);

    await expect(answer).resolves.toBe(true);
  });

  it('settle чужого id игнорируется — закрытие устаревшего диалога не роняет свежий', async () => {
    const store = createConfirmStore();
    const first = store.request(REQ);
    const staleId = store.getSnapshot()!.id;
    store.settle(staleId, true);
    await expect(first).resolves.toBe(true);

    const second = store.request(REQ);
    store.settle(staleId, true);
    expect(store.getSnapshot()).not.toBeNull();

    store.settle(store.getSnapshot()!.id, false);
    await expect(second).resolves.toBe(false);
  });

  it('новый запрос поверх незакрытого отвечает старому false и показывает новый', async () => {
    const store = createConfirmStore();
    const first = store.request(REQ);
    const second = store.request({ ...REQ, title: 'Удалить?' });

    await expect(first).resolves.toBe(false);
    expect(store.getSnapshot()).toMatchObject({ title: 'Удалить?' });

    store.settle(store.getSnapshot()!.id, true);
    await expect(second).resolves.toBe(true);
  });

  it('отписка отключает уведомления', () => {
    const store = createConfirmStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    unsubscribe();

    void store.request(REQ);
    expect(listener).not.toHaveBeenCalled();
  });
});
