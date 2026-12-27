import { describe, it, expect, vi } from 'vitest';
import { tailUntilTerminal, terminalEvent } from '../deploys.js';
import type { SSEEvent } from '../../lib/sse.js';

// A minimal synchronous event bus mirroring runtime.bus.subscribe.
function fakeBus() {
  const subs = new Map<string, (e: SSEEvent) => void>();
  let seq = 0;
  return {
    subscribe(projectId: string, cb: (e: SSEEvent) => void): () => void {
      const id = `${projectId}#${seq++}`;
      subs.set(id, cb);
      return () => subs.delete(id);
    },
    emit(projectId: string, event: SSEEvent) {
      for (const [id, cb] of subs) if (id.startsWith(`${projectId}#`)) cb(event);
    },
    get size() {
      return subs.size;
    },
  };
}

describe('terminalEvent', () => {
  it('maps success → complete, failure → error, cancelled → a non-error status event', () => {
    expect(terminalEvent({ status: 'success', error: null }).type).toBe('complete');
    expect(terminalEvent({ status: 'failed', error: 'boom' })).toMatchObject({
      type: 'error',
      error: 'boom',
    });
    // A cancelled deploy is not a failure: reconnecting or replaying history
    // for it must not render as an error (deploy-cancel feature).
    expect(terminalEvent({ status: 'cancelled', error: null })).toMatchObject({
      type: 'status',
      status: 'cancelled',
    });
  });
});

describe('tailUntilTerminal (AUDIT T2.9 — no SSE hang)', () => {
  it('resolves via a live terminal event and unsubscribes', async () => {
    const bus = fakeBus();
    const sent: SSEEvent[] = [];
    const send = async (e: SSEEvent) => void sent.push(e);

    const done = tailUntilTerminal({
      subscribe: bus.subscribe,
      readStatus: () => ({ status: 'building', error: null }), // not terminal at recheck
      projectId: 'p1',
      deploymentId: 'd1',
      send,
    });

    // Deploy finishes AFTER we're listening → normal live path.
    bus.emit('p1', { type: 'log', message: 'working', timestamp: 't' });
    bus.emit('p1', { type: 'complete', message: 'done', timestamp: 't' });

    await done;
    expect(sent.some((e) => e.type === 'complete')).toBe(true);
    expect(bus.size).toBe(0); // unsubscribed
  });

  it('does NOT hang when the deploy went terminal in the subscribe race window', async () => {
    const bus = fakeBus();
    const sent: SSEEvent[] = [];
    const send = async (e: SSEEvent) => void sent.push(e);

    // The bus will NEVER emit (the terminal event fired before we subscribed),
    // but the post-subscribe recheck sees the finished status.
    const done = tailUntilTerminal({
      subscribe: bus.subscribe,
      readStatus: () => ({ status: 'success', error: null }),
      projectId: 'p1',
      deploymentId: 'd1',
      send,
    });

    // If the fix were absent this would hang forever; a timeout guards the test.
    await expect(
      Promise.race([
        done.then(() => 'resolved'),
        new Promise((r) => setTimeout(() => r('hung'), 200)),
      ]),
    ).resolves.toBe('resolved');

    expect(sent.at(-1)?.type).toBe('complete');
    expect(bus.size).toBe(0);
  });

  it('resolves on a live {type:status, status:cancelled} event (deploy-cancel)', async () => {
    const bus = fakeBus();
    const sent: SSEEvent[] = [];
    const send = async (e: SSEEvent) => void sent.push(e);

    const done = tailUntilTerminal({
      subscribe: bus.subscribe,
      readStatus: () => ({ status: 'building', error: null }), // not terminal at recheck
      projectId: 'p1',
      deploymentId: 'd1',
      send,
    });

    bus.emit('p1', { type: 'log', message: 'working', timestamp: 't' });
    bus.emit('p1', {
      type: 'status',
      status: 'cancelled',
      message: 'Деплой отменён',
      timestamp: 't',
    });

    await expect(
      Promise.race([
        done.then(() => 'resolved'),
        new Promise((r) => setTimeout(() => r('hung'), 200)),
      ]),
    ).resolves.toBe('resolved');
    expect(bus.size).toBe(0); // unsubscribed — stream actually closed
  });

  it('does NOT resolve on a non-cancelled status event (e.g. mid-pipeline progress)', async () => {
    const bus = fakeBus();
    const sent: SSEEvent[] = [];
    const send = async (e: SSEEvent) => void sent.push(e);

    const done = tailUntilTerminal({
      subscribe: bus.subscribe,
      readStatus: () => ({ status: 'building', error: null }),
      projectId: 'p1',
      deploymentId: 'd1',
      send,
    });

    bus.emit('p1', { type: 'status', status: 'building', message: 'still going', timestamp: 't' });
    bus.emit('p1', { type: 'complete', message: 'done', timestamp: 't' });

    await done;
    expect(sent.map((e) => e.type)).toEqual(['status', 'complete']);
  });

  it('stops the stream if send throws (client disconnected)', async () => {
    const bus = fakeBus();
    const send = vi.fn(async () => {
      throw new Error('client gone');
    });

    const done = tailUntilTerminal({
      subscribe: bus.subscribe,
      readStatus: () => ({ status: 'building', error: null }),
      projectId: 'p1',
      deploymentId: 'd1',
      send,
    });

    bus.emit('p1', { type: 'log', message: 'x', timestamp: 't' });
    await done;
    expect(bus.size).toBe(0);
  });

  // I2 (cancel-deploy review round): the queued-cancel route emit is
  // project-scoped on the bus and names the deployment it actually
  // cancelled. A stream pinned to a DIFFERENT deployment in the same project
  // must ignore it — only the route-level integration test (deploys-cancel
  // test file) proves the full "two deploys, one project" scenario; these
  // pin the filter itself down at the unit level.
  it('ignores a status event that explicitly names a different deployment', async () => {
    const bus = fakeBus();
    const sent: SSEEvent[] = [];
    const send = async (e: SSEEvent) => void sent.push(e);

    const done = tailUntilTerminal({
      subscribe: bus.subscribe,
      readStatus: () => ({ status: 'building', error: null }),
      projectId: 'p1',
      deploymentId: 'A',
      send,
    });

    // Some OTHER deployment ('B') in the same project got cancelled while
    // queued — must not be mistaken for THIS stream's own deploy finishing.
    bus.emit('p1', {
      type: 'status',
      status: 'cancelled',
      message: 'Деплой отменён',
      timestamp: 't',
      deploymentId: 'B',
    });

    await expect(
      Promise.race([
        done.then(() => 'resolved'),
        new Promise((r) => setTimeout(() => r('hung'), 200)),
      ]),
    ).resolves.toBe('hung'); // still open — correctly ignored
    expect(sent).toHaveLength(0);
    expect(bus.size).toBe(1); // still subscribed

    // Its OWN cancellation still resolves it normally.
    bus.emit('p1', {
      type: 'status',
      status: 'cancelled',
      message: 'Деплой отменён',
      timestamp: 't',
      deploymentId: 'A',
    });
    await expect(
      Promise.race([
        done.then(() => 'resolved'),
        new Promise((r) => setTimeout(() => r('hung'), 200)),
      ]),
    ).resolves.toBe('resolved');
    expect(bus.size).toBe(0);
  });

  /**
   * §3.9. До этой задачи фильтр смотрел ТОЛЬКО на `status`-события: шина
   * адресуется по `projectId`, а `complete`/`error`/`log`/`step` ехали по ней
   * безымянными. Из-за этого консоль, подключённая к ещё не начавшемуся
   * деплою (`selectStreamTarget` берёт САМЫЙ НОВЫЙ активный, то есть очередной),
   * получала терминальное событие ПАРАЛЛЕЛЬНОГО живого деплоя, закрывалась на
   * нём и оставляла свой деплой на осиротевшем сокете.
   */
  describe('§3.9 — фильтр по deploymentId на ВСЕХ событиях, а не только на status', () => {
    it('не закрывается на complete чужого деплоя и дожидается своего', async () => {
      const bus = fakeBus();
      const sent: SSEEvent[] = [];
      const send = async (e: SSEEvent) => void sent.push(e);

      const done = tailUntilTerminal({
        subscribe: bus.subscribe,
        readStatus: () => ({ status: 'queued', error: null }),
        projectId: 'p1',
        deploymentId: 'A',
        send,
      });

      // Параллельный деплой B того же проекта завершился.
      bus.emit('p1', { type: 'log', message: 'B строит', timestamp: 't', deploymentId: 'B' });
      bus.emit('p1', { type: 'complete', message: 'done', timestamp: 't', deploymentId: 'B' });

      await expect(
        Promise.race([
          done.then(() => 'resolved'),
          new Promise((r) => setTimeout(() => r('hung'), 200)),
        ]),
      ).resolves.toBe('hung');
      expect(sent).toHaveLength(0); // чужой лог в чужую консоль не уехал
      expect(bus.size).toBe(1);

      bus.emit('p1', { type: 'complete', message: 'done', timestamp: 't', deploymentId: 'A' });
      await done;
      expect(sent.map((e) => e.type)).toEqual(['complete']);
      expect(bus.size).toBe(0);
    });

    it('не закрывается на error чужого деплоя', async () => {
      const bus = fakeBus();
      const sent: SSEEvent[] = [];
      const send = async (e: SSEEvent) => void sent.push(e);

      const done = tailUntilTerminal({
        subscribe: bus.subscribe,
        readStatus: () => ({ status: 'queued', error: null }),
        projectId: 'p1',
        deploymentId: 'A',
        send,
      });

      bus.emit('p1', { type: 'error', error: 'boom', timestamp: 't', deploymentId: 'B' });

      await expect(
        Promise.race([
          done.then(() => 'resolved'),
          new Promise((r) => setTimeout(() => r('hung'), 200)),
        ]),
      ).resolves.toBe('hung');
      expect(sent).toHaveLength(0);

      bus.emit('p1', { type: 'error', error: 'boom', timestamp: 't', deploymentId: 'A' });
      await done;
      expect(sent.map((e) => e.type)).toEqual(['error']);
    });

    it('чужие log/step не попадают в консоль соседнего деплоя', async () => {
      const bus = fakeBus();
      const sent: SSEEvent[] = [];
      const send = async (e: SSEEvent) => void sent.push(e);

      const done = tailUntilTerminal({
        subscribe: bus.subscribe,
        readStatus: () => ({ status: 'building', error: null }),
        projectId: 'p1',
        deploymentId: 'A',
        send,
      });

      bus.emit('p1', { type: 'log', message: 'чужой', timestamp: 't', deploymentId: 'B' });
      bus.emit('p1', {
        type: 'step',
        step: 'build' as never,
        status: 'running',
        message: 'Building...',
        timestamp: 't',
        deploymentId: 'B',
      });
      bus.emit('p1', { type: 'log', message: 'свой', timestamp: 't', deploymentId: 'A' });
      bus.emit('p1', { type: 'complete', message: 'done', timestamp: 't', deploymentId: 'A' });

      await done;
      expect(sent.map((e) => (e.type === 'log' ? e.message : e.type))).toEqual([
        'свой',
        'complete',
      ]);
    });
  });

  it('passes through a status event with no deploymentId field (guest-ветка и любой источник вне пайплайна)', async () => {
    const bus = fakeBus();
    const sent: SSEEvent[] = [];
    const send = async (e: SSEEvent) => void sent.push(e);

    const done = tailUntilTerminal({
      subscribe: bus.subscribe,
      readStatus: () => ({ status: 'building', error: null }),
      projectId: 'p1',
      deploymentId: 'A',
      send,
    });

    bus.emit('p1', {
      type: 'status',
      status: 'cancelled',
      message: 'Деплой отменён',
      timestamp: 't',
      // no deploymentId. С §3.9 пайплайн ставит его на КАЖДОМ своём эмите, но
      // фильтр остаётся fail-open: безымянное событие проходит. Иначе консоль
      // guest-деплоя (ветка не тронута, режим похоронен) и любого будущего
      // источника вне пайплайна молча ослепла бы.
    });

    await expect(
      Promise.race([
        done.then(() => 'resolved'),
        new Promise((r) => setTimeout(() => r('hung'), 200)),
      ]),
    ).resolves.toBe('resolved');
    expect(sent).toHaveLength(1);
  });
});
