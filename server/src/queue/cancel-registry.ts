/**
 * In-memory registry for tracking cancellable in-flight deploys.
 *
 * The job worker runs in-process within the control plane, so we track
 * deployments in memory and signal cancellation via AbortController. When the
 * panel process dies, the entire registry and all associated jobs go with it;
 * the lease-sweep will reclaim the job on restart (AUDIT T4.5). This is safe
 * because cancellation is a graceful shutdown hint, not a persistence
 * requirement — any partial work gets rolled back or retried on the next
 * deploy.
 */

/**
 * Why an aborted signal was aborted (review finding F1b, task П2). A signal
 * this module hands out can be aborted for TWO unrelated reasons, and a
 * caller that only checks `signal.aborted` cannot tell them apart:
 *
 *   - CANCEL_REASON_USER: `requestCancel` — the owner actually asked this
 *     deployment to stop.
 *   - CANCEL_REASON_SUPERSEDED: `registerDeploy` aborted a STALE handler's
 *     old controller because a fresh one just registered under the same
 *     deploymentId (lease-sweep re-dispatch racing a handler that has not
 *     unregistered yet). The stale handler's build is not necessarily being
 *     stopped by anyone — a fresh handler for the same deployment may still
 *     be relying on it.
 *
 * `AbortController.abort(reason)`/`AbortSignal.reason` is the standard way
 * to carry this: it travels WITH the signal object itself, which is exactly
 * what a stale handler is still holding after the registry has moved on to
 * a new entry for the same deploymentId — a lookup by deploymentId would
 * find the WRONG (new) entry.
 */
export const CANCEL_REASON_USER = 'user-cancel' as const;
export const CANCEL_REASON_SUPERSEDED = 'superseded' as const;

interface RegistryEntry {
  controller: AbortController;
  cancellable: boolean;
  cancelRequested: boolean;
}

const registry = new Map<string, RegistryEntry>();

/**
 * Register a new deployable job. Returns an AbortSignal that will be
 * aborted if requestCancel is called before markUncancellable.
 *
 * If a deployment with this ID already exists (e.g., due to lease-sweep
 * re-dispatching while a stale handler still runs), the old controller is
 * aborted (reason: CANCEL_REASON_SUPERSEDED, NOT a user cancel — see the doc
 * comment above) to signal the stale handler to stop, and a fresh entry is
 * created. Last register wins; the previous handler's signal is aborted.
 */
export function registerDeploy(deploymentId: string): AbortSignal {
  const old = registry.get(deploymentId);
  if (old) {
    // Abort the stale handler's signal so it terminates gracefully. Reason
    // matters: this is NOT the user cancelling — see CANCEL_REASON_SUPERSEDED.
    old.controller.abort(CANCEL_REASON_SUPERSEDED);
  }
  const controller = new AbortController();
  registry.set(deploymentId, {
    controller,
    cancellable: true,
    cancelRequested: false,
  });
  return controller.signal;
}

/**
 * Mark a deployment as past the point of no return. After this call,
 * requestCancel will return false and the signal will not be aborted.
 * Idempotent.
 */
export function markUncancellable(deploymentId: string): void {
  const entry = registry.get(deploymentId);
  if (entry) {
    entry.cancellable = false;
  }
}

/**
 * Request cancellation of a deployment. Returns true if the abort signal
 * was sent (i.e., the deployment was registered and still cancellable).
 * Returns false if the deployment is not in the registry or already
 * uncancellable. Idempotent: multiple calls on the same deployment are
 * harmless.
 */
export function requestCancel(deploymentId: string): boolean {
  const entry = registry.get(deploymentId);
  if (!entry || !entry.cancellable) {
    return false;
  }
  entry.cancelRequested = true;
  entry.controller.abort(CANCEL_REASON_USER);
  return true;
}

/**
 * Whether this deployment is currently tracked here at all.
 *
 * Exists because `requestCancel` returning false conflates two very different
 * situations, and the API answer differs between them (spec §3):
 *
 *   - registered but no longer cancellable → past the point of no return,
 *     the deploy IS running and will finish → 409 TOO_LATE;
 *   - not registered → nobody in THIS process is running it. Either it never
 *     registered (guest deploys return to the guest handler before
 *     `registerDeploy`), or the panel restarted and took the whole registry
 *     with it while the DB row still reads 'building' → 409 NOT_RUNNING.
 *
 * Answering TOO_LATE for the second case told the user "activation already
 * started, too late" about a deploy that may never have reached activation at
 * all — or is still building on a guest server.
 */
export function isRegistered(deploymentId: string): boolean {
  return registry.has(deploymentId);
}

/**
 * Check if cancellation was requested for this deployment (even if it was
 * later marked uncancellable). Useful for catching cancellation in error
 * handlers.
 */
export function wasCancelRequested(deploymentId: string): boolean {
  const entry = registry.get(deploymentId);
  return entry?.cancelRequested ?? false;
}

/**
 * Remove a deployment from the registry. Safe to call on unknown ids.
 *
 * When signal is provided, delete the entry ONLY if it matches the current
 * entry's signal. This prevents a stale handler (from a re-dispatched job
 * before lease-sweep) from accidentally deleting the live handler's entry.
 * If signal is omitted, deletes unconditionally (for test cleanup).
 */
export function unregisterDeploy(deploymentId: string, signal?: AbortSignal): void {
  if (signal === undefined) {
    // No ownership check; unconditional delete (test/cleanup path)
    registry.delete(deploymentId);
  } else {
    // Only delete if the caller owns the current entry
    const entry = registry.get(deploymentId);
    if (entry && entry.controller.signal === signal) {
      registry.delete(deploymentId);
    }
  }
}

/**
 * Return the number of registered deployments. For testing only.
 */
export function _registrySize(): number {
  return registry.size;
}

/**
 * Clear all registered deployments. For testing only.
 */
export function _clearRegistry(): void {
  registry.clear();
}
