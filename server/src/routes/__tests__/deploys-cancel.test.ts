import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { projects, deployments, jobs } from '@fd/db';
import type { DbClient } from '@fd/db';
import { createDeploysRouter } from '../deploys.js';
import { enqueueDeploy, claimNextJob } from '../../queue/job-queue.js';
import { registerDeploy, _clearRegistry } from '../../queue/cancel-registry.js';
import type { SSEEvent } from '../../lib/sse.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';
import { listAudit } from '../../services/audit-service.js';
import { ensureOwnerUser } from '../../services/user-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

// A minimal synchronous event bus mirroring runtime.bus, but exposed to the
// test so it can emit "live" events into an in-flight SSE request.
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

// M7: a single `setTimeout(0)` before emitting into an in-flight request is a
// flake risk — nothing guarantees the handler reached `subscribe` by the next
// tick under load. Poll `bus.size` (like deploys-sse.test.ts's fakeBus) until
// a subscriber shows up, with a deadline so a real regression still fails
// fast instead of hanging.
async function waitForSubscriber(bus: { size: number }, deadlineMs = 1000): Promise<void> {
  const start = Date.now();
  while (bus.size === 0) {
    if (Date.now() - start > deadlineMs) {
      throw new Error(`timed out waiting for a bus subscriber after ${deadlineMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 1));
  }
}

/** Same idea as `waitForSubscriber`, but for pinning two streams open at once
 * (I2 test below) — a bare `size === 0` check would pass the moment the
 * first stream subscribes, before the second one has. */
async function waitForSubscriberCount(
  bus: { size: number },
  count: number,
  deadlineMs = 1000,
): Promise<void> {
  const start = Date.now();
  while (bus.size < count) {
    if (Date.now() - start > deadlineMs) {
      throw new Error(
        `timed out waiting for ${count} bus subscribers after ${deadlineMs}ms (have ${bus.size})`,
      );
    }
    await new Promise((r) => setTimeout(r, 1));
  }
}

function fakeRuntime(bus: ReturnType<typeof fakeBus> = fakeBus()) {
  return {
    bus,
    controller: { wake: () => {} },
  } as never;
}

function makeApp(
  db: DbClient,
  runtime: ReturnType<typeof fakeRuntime> = fakeRuntime(),
  callerId?: string,
) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  // Task П4: these mount a single router without the real middleware stack, so
  // nothing would put a caller on the context and every `requirePermission`
  // gate would answer 403 — correct fail-closed behaviour, hence the explicit
  // owner here. Role-specific refusals are covered by permissions.test.ts.
  // `audit_log.user_id` is a real FK, so a made-up caller id makes every audit
  // write fail (best-effort: swallowed) — tests that assert on the trail must
  // pass the id of a row that exists.
  app.use('*', withUser({ role: 'owner', ...(callerId ? { id: callerId } : {}) }));
  app.route('/api/projects', createDeploysRouter(runtime));
  return app;
}

// The migrations already seed the local server row (0005), so reuse it.
const LOCAL_SERVER = 'localsrv00000001';
const SHA = 'a'.repeat(40);

function seedProject(db: DbClient, id: string) {
  db.insert(projects)
    .values({
      id,
      name: id,
      serverId: LOCAL_SERVER,
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      baseDir: `/srv/frostdeploy/${id}`,
      serviceName: `fd-${id}`,
      status: 'created',
    })
    .run();
}

function addDeploy(db: DbClient, id: string, projectId: string, status: string) {
  db.insert(deployments)
    .values({
      id,
      projectId,
      commitSha: SHA,
      status: status as never,
      triggeredBy: 'manual',
    })
    .run();
}

describe('POST /:id/deployments/:deployId/cancel', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;
  let ownerId: string;

  beforeEach(() => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    db = drizzle(sqlite, { schema }) as unknown as DbClient;
    migrate(db as never, { migrationsFolder: MIGRATIONS });
    seedProject(db, 'p1');
    seedProject(db, 'p2');
    ownerId = ensureOwnerUser(db, 'owner-hash').id;
    app = makeApp(db, fakeRuntime(), ownerId);
  });

  afterEach(() => {
    _clearRegistry();
  });

  it('404s NOT_FOUND when the deployment does not exist', async () => {
    const res = await app.request('/api/projects/p1/deployments/nope/cancel', { method: 'POST' });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
  });

  it('404s NOT_FOUND when the deployment belongs to another project', async () => {
    addDeploy(db, 'd1', 'p2', 'building');
    const res = await app.request('/api/projects/p1/deployments/d1/cancel', { method: 'POST' });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
  });

  it('cancels a queued deploy: 200 {cancelled:true}, job and deployment rows flipped', async () => {
    const { jobId, deploymentId } = enqueueDeploy(db, {
      projectId: 'p1',
      serverId: LOCAL_SERVER,
      sha: SHA,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });

    const res = await app.request(`/api/projects/p1/deployments/${deploymentId}/cancel`, {
      method: 'POST',
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ success: true, data: { cancelled: true } });

    const jobRow = db.select().from(jobs).where(eq(jobs.id, jobId)).get();
    expect(jobRow?.status).toBe('cancelled');
    expect(jobRow?.finishedAt).toBeTruthy();

    const depRow = db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(depRow?.status).toBe('cancelled');
    expect(depRow?.finishedAt).toBeTruthy();
  });

  it('records deploy.cancelled for an ACCEPTED cancel, from the caller (review SPEC-1)', async () => {
    const { deploymentId } = enqueueDeploy(db, {
      projectId: 'p1',
      serverId: LOCAL_SERVER,
      sha: SHA,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });

    await app.request(`/api/projects/p1/deployments/${deploymentId}/cancel`, { method: 'POST' });

    const entries = listAudit(db, { event: 'deploy.cancelled' });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.username).toBe('owner');
    expect(entries[0]!.details).toMatchObject({
      projectId: 'p1',
      deploymentId,
      fromStatus: 'queued',
    });
  });

  it('records NOTHING for a REFUSED cancel — a no-op is not an event', async () => {
    // A trail full of "someone tried and nothing happened" is a trail nobody
    // reads, and here it would also be floodable by retrying a stale button.
    addDeploy(db, 'd-late', 'p1', 'building');
    const res = await app.request('/api/projects/p1/deployments/d-late/cancel', {
      method: 'POST',
    });
    expect(res.status).toBe(409);
    expect(listAudit(db, { event: 'deploy.cancelled' })).toHaveLength(0);
  });

  it('cancels a running (building) deploy registered in the cancel-registry: 202 {cancelling:true}', async () => {
    addDeploy(db, 'd1', 'p1', 'building');
    const signal = registerDeploy('d1');
    expect(signal.aborted).toBe(false);

    const res = await app.request('/api/projects/p1/deployments/d1/cancel', { method: 'POST' });
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body).toEqual({ success: true, data: { cancelling: true } });
    expect(signal.aborted).toBe(true);
  });

  it('cancels a running (deploying) deploy registered in the cancel-registry: 202 {cancelling:true}', async () => {
    addDeploy(db, 'd1', 'p1', 'deploying');
    registerDeploy('d1');

    const res = await app.request('/api/projects/p1/deployments/d1/cancel', { method: 'POST' });
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body).toEqual({ success: true, data: { cancelling: true } });
  });

  // Final review, I1. Both of the next two used to answer TOO_LATE, because
  // `requestCancel` returns false for "past the point of no return" AND for
  // "not tracked here at all". Only the first of those is actually too late;
  // the second must not claim activation started.
  it('409s NOT_RUNNING for a row reading building that was never registered (guest deploy / panel restart)', async () => {
    addDeploy(db, 'd1', 'p1', 'building');
    // Not registered at all — a guest deploy (handleGuestDeployJob returns
    // before registerDeploy) or an orphan left by a panel restart.
    const res = await app.request('/api/projects/p1/deployments/d1/cancel', { method: 'POST' });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body).toMatchObject({ success: false, error: { code: 'NOT_RUNNING' } });
    // And the text must not claim the deploy is activating or finished: it may
    // still be building on a guest server.
    expect(body.error.message).not.toMatch(/активиру|заверш/i);
  });

  it('409s NOT_RUNNING once the registry entry is gone but the row still reads deploying', async () => {
    const { unregisterDeploy } = await import('../../queue/cancel-registry.js');
    addDeploy(db, 'd1', 'p1', 'deploying');
    registerDeploy('d1');
    unregisterDeploy('d1'); // e.g. the handler's finally already ran

    const res = await app.request('/api/projects/p1/deployments/d1/cancel', { method: 'POST' });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ success: false, error: { code: 'NOT_RUNNING' } });
  });

  it('409s TOO_LATE for a running deploy past the point of no return (markUncancellable)', async () => {
    const { markUncancellable } = await import('../../queue/cancel-registry.js');
    addDeploy(db, 'd1', 'p1', 'deploying');
    registerDeploy('d1');
    markUncancellable('d1');

    const res = await app.request('/api/projects/p1/deployments/d1/cancel', { method: 'POST' });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ success: false, error: { code: 'TOO_LATE' } });
  });

  it.each(['success', 'failed', 'cancelled'])(
    '409s NOT_RUNNING for a terminal deploy (%s)',
    async (status) => {
      addDeploy(db, 'd1', 'p1', status);
      const res = await app.request('/api/projects/p1/deployments/d1/cancel', { method: 'POST' });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body).toMatchObject({ success: false, error: { code: 'NOT_RUNNING' } });
    },
  );

  // Edge case called out in the task brief: a queued deployment whose job gets
  // claimed by the worker in the window between the caller's status read and
  // cancelQueuedDeploy's transaction. handleDeployJob only flips the
  // deployment row to 'building' after registerDeploy runs, so right after
  // claimNextJob the deployment row still reads 'queued' while the job row
  // reads 'running' — cancelQueuedDeploy's WHERE (status='queued') then
  // matches no job row, and the route must fall through to the running-deploy
  // path (requestCancel) rather than falsely reporting {cancelled:true}.
  it('falls through to the honest 409 when the job was claimed between the read and the transaction', async () => {
    const { deploymentId } = enqueueDeploy(db, {
      projectId: 'p1',
      serverId: LOCAL_SERVER,
      sha: SHA,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });

    // Simulate the worker claiming the job. This does NOT register the
    // deployment in the cancel-registry (only handleDeployJob does that) and
    // does NOT touch the deployment row's status — only handleDeployJob does.
    const claimed = claimNextJob(db);
    expect(claimed?.status).toBe('running');

    const depRowBefore = db
      .select()
      .from(deployments)
      .where(eq(deployments.id, deploymentId))
      .get();
    expect(depRowBefore?.status).toBe('queued'); // still reads queued

    const res = await app.request(`/api/projects/p1/deployments/${deploymentId}/cancel`, {
      method: 'POST',
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    // NOT_RUNNING, not TOO_LATE (final review, I1): registerDeploy hasn't run
    // yet in this window, so nothing is tracked — and the deploy is nowhere
    // near activation. The window is sub-millisecond; a retry lands on the
    // registered handler and gets a real 202 (next test).
    expect(body).toMatchObject({ success: false, error: { code: 'NOT_RUNNING' } });

    // Definitely not a fake success.
    expect(res.status).not.toBe(200);
    const jobRow = db.select().from(jobs).where(eq(jobs.id, claimed!.id)).get();
    expect(jobRow?.status).toBe('running'); // untouched by the cancel endpoint
  });

  // M4: the other leg of the claim-race — once the worker has both claimed
  // the job AND registered the deployment (handleDeployJob does both, in that
  // order, before flipping the deployment row to 'building'), the cancel
  // route's fallthrough must find it cancellable and answer 202, not 409.
  it('falls through to a real 202 when the job was claimed AND registered before the transaction', async () => {
    const { deploymentId } = enqueueDeploy(db, {
      projectId: 'p1',
      serverId: LOCAL_SERVER,
      sha: SHA,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });

    claimNextJob(db);
    const signal = registerDeploy(deploymentId);

    const res = await app.request(`/api/projects/p1/deployments/${deploymentId}/cancel`, {
      method: 'POST',
    });
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body).toEqual({ success: true, data: { cancelling: true } });
    expect(signal.aborted).toBe(true);
  });

  // M5: the supersede path called out in the brief. Two enqueues for the same
  // project coalesce (job-queue.ts's coalescing invariant, T2.8) — the FIRST
  // deployment row is immediately flipped to 'cancelled' at enqueue time, the
  // job payload now points at the SECOND. Cancelling the superseded one must
  // be an honest "it's not running" 409, and cancelling the current queued
  // one must actually work.
  it('supersede: cancelling the coalesced-away deploy 409s, cancelling the current queued one 200s', async () => {
    const first = enqueueDeploy(db, {
      projectId: 'p1',
      serverId: LOCAL_SERVER,
      sha: SHA,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    const second = enqueueDeploy(db, {
      projectId: 'p1',
      serverId: LOCAL_SERVER,
      sha: SHA,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    expect(second.coalesced).toBe(true);

    const staleRes = await app.request(
      `/api/projects/p1/deployments/${first.deploymentId}/cancel`,
      { method: 'POST' },
    );
    expect(staleRes.status).toBe(409);
    const staleBody = await staleRes.json();
    expect(staleBody).toMatchObject({ success: false, error: { code: 'NOT_RUNNING' } });

    const currentRes = await app.request(
      `/api/projects/p1/deployments/${second.deploymentId}/cancel`,
      { method: 'POST' },
    );
    expect(currentRes.status).toBe(200);
    const currentBody = await currentRes.json();
    expect(currentBody).toEqual({ success: true, data: { cancelled: true } });
  });
});

// Additional mandatory scope (Task 3 review finding, server side): a
// cancelled deploy must be a terminal SSE state, and reconnecting/replaying
// history for it must render as a cancel, not a failure.
describe('POST /:id/rollback/:sha — audit (review SPEC-1)', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    db = drizzle(sqlite, { schema }) as unknown as DbClient;
    migrate(db as never, { migrationsFolder: MIGRATIONS });
    seedProject(db, 'p1');
    app = makeApp(db, fakeRuntime(), ensureOwnerUser(db, 'owner-hash').id);
  });

  afterEach(() => {
    _clearRegistry();
  });

  it('records deploy.triggered with via:rollback from the caller', async () => {
    // A rollback puts OLD code over what is live right now — arguably the
    // deploy most worth having in the trail, and the one the first cut missed.
    addDeploy(db, 'd-old', 'p1', 'success');

    const res = await app.request(`/api/projects/p1/rollback/${SHA}`, { method: 'POST' });
    expect(res.status).toBe(200);

    const entries = listAudit(db, { event: 'deploy.triggered' });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.username).toBe('owner');
    expect(entries[0]!.details).toMatchObject({
      projectId: 'p1',
      via: 'rollback',
      sha: SHA.slice(0, 12),
    });
  });

  it('records nothing when the sha was never deployed successfully', async () => {
    const res = await app.request(`/api/projects/p1/rollback/${'b'.repeat(40)}`, {
      method: 'POST',
    });
    expect(res.status).toBe(400);
    expect(listAudit(db, { event: 'deploy.triggered' })).toHaveLength(0);
  });
});

describe('deploy SSE stream treats cancelled as terminal (not an error)', () => {
  let db: DbClient;

  beforeEach(() => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    db = drizzle(sqlite, { schema }) as unknown as DbClient;
    migrate(db as never, { migrationsFolder: MIGRATIONS });
    seedProject(db, 'p1');
  });

  it('a reconnect/history stream for an already-cancelled deploy renders a cancel, not an error', async () => {
    addDeploy(db, 'd1', 'p1', 'cancelled');
    const app = makeApp(db);

    const res = await app.request('/api/projects/p1/deploy/stream');
    expect(res.status).toBe(200);
    const body = await res.text();

    expect(body).toContain('"status":"cancelled"');
    expect(body).not.toContain('"type":"error"');
  });

  it('a live cancellation event closes an in-flight stream instead of hanging', async () => {
    const bus = fakeBus();
    addDeploy(db, 'd1', 'p1', 'building');
    const app = makeApp(db, fakeRuntime(bus));

    const resPromise = app.request('/api/projects/p1/deploy/stream');
    await waitForSubscriber(bus);
    bus.emit('p1', {
      type: 'status',
      status: 'cancelled',
      message: 'Деплой отменён',
      timestamp: new Date().toISOString(),
    });

    const res = await Promise.race([
      resPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('hung')), 1000)),
    ]);
    const body = await res.text();
    expect(body).toContain('"status":"cancelled"');
    expect(body).not.toContain('"type":"error"');
  });

  // I1: cancelling a QUEUED deploy used to only touch the DB — a live console
  // subscribed via /deploy/stream (tailUntilTerminal, bus-only) would spin on
  // "queued" forever since nothing ever fired on the bus. The route must emit
  // the same {type:'status', status:'cancelled'} shape the pipeline emits for
  // a running cancel, so the subscribed stream actually terminates.
  it('cancelling a QUEUED deploy emits a terminal event that resolves a live subscribed stream', async () => {
    const bus = fakeBus();
    const runtime = fakeRuntime(bus);
    const streamApp = makeApp(db, runtime);
    const cancelApp = makeApp(db, runtime); // same runtime/bus, separate router instance

    const { deploymentId } = enqueueDeploy(db, {
      projectId: 'p1',
      serverId: LOCAL_SERVER,
      sha: SHA,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });

    const streamResPromise = streamApp.request('/api/projects/p1/deploy/stream');
    await waitForSubscriber(bus);

    const cancelRes = await cancelApp.request(
      `/api/projects/p1/deployments/${deploymentId}/cancel`,
      { method: 'POST' },
    );
    expect(cancelRes.status).toBe(200);

    const streamRes = await Promise.race([
      streamResPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('hung')), 1000)),
    ]);
    const body = await streamRes.text();
    expect(body).toContain('"status":"cancelled"');
    expect(body).not.toContain('"type":"error"');
  });

  // I2 (cancel-deploy review round): the queued-cancel emit above is
  // project-scoped on the bus — a stream pinned to a DIFFERENT, still-running
  // deploy in the same project used to receive it too and wrongly close
  // itself as "cancelled". Two deploys for one project: A is running with its
  // console already open, B gets triggered afterwards and is cancelled while
  // still queued. Only B's own stream should terminate.
  it('a queued cancel is scoped to its own deployment: a stream pinned to a different running deploy in the same project is unaffected', async () => {
    const bus = fakeBus();
    const runtime = fakeRuntime(bus);

    // A is the only ACTIVE deploy when its console connects, so
    // selectStreamTarget resolves the stream to A.
    addDeploy(db, 'A', 'p1', 'building');
    const streamAppA = makeApp(db, runtime);
    const streamAPromise = streamAppA.request('/api/projects/p1/deploy/stream');
    await waitForSubscriber(bus);

    // A second deploy for the same project, triggered while A is still
    // running. enqueueDeploy only coalesces with an existing QUEUED job —
    // there isn't one (A is 'building', not 'queued') — so this creates a
    // genuinely separate deployment row rather than superseding A.
    const { deploymentId: bId } = enqueueDeploy(db, {
      projectId: 'p1',
      serverId: LOCAL_SERVER,
      sha: SHA,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });

    // B is now the most-recently-created ACTIVE deploy, so a freshly opened
    // stream resolves to B, not A (selectStreamTarget orders by createdAt).
    const streamAppB = makeApp(db, runtime);
    const streamBPromise = streamAppB.request('/api/projects/p1/deploy/stream');
    await waitForSubscriberCount(bus, 2);

    const cancelApp = makeApp(db, runtime);
    const cancelRes = await cancelApp.request(`/api/projects/p1/deployments/${bId}/cancel`, {
      method: 'POST',
    });
    expect(cancelRes.status).toBe(200);

    // B's own stream resolves from its own cancellation.
    const streamBRes = await Promise.race([
      streamBPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('B hung')), 1000)),
    ]);
    const bodyB = await streamBRes.text();
    expect(bodyB).toContain('"status":"cancelled"');

    // A's stream must NOT have resolved from B's cancellation. `app.request`
    // itself resolves as soon as the streamed Response exists (headers only)
    // — it's reading the BODY (`.text()`) that actually blocks until the
    // handler's callback finishes, same as every other "hung?" check in this
    // file. Still open, waiting on its own terminal event, and still
    // subscribed.
    const resA = await streamAPromise;
    const aBodySettled = await Promise.race([
      resA.text().then(() => 'settled' as const),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 300)),
    ]);
    expect(aBodySettled).toBe('timeout');
    expect(bus.size).toBe(1); // only A's stream still subscribed
  });
});
