import { describe, it, expect, afterEach } from 'vitest';
import {
  registerDeploy,
  markUncancellable,
  requestCancel,
  wasCancelRequested,
  unregisterDeploy,
  _registrySize,
  _clearRegistry,
  CANCEL_REASON_USER,
  CANCEL_REASON_SUPERSEDED,
} from '../cancel-registry.js';

describe('cancel-registry', () => {
  afterEach(() => {
    // Clean up registry after each test
    _clearRegistry();
  });

  it('registers a deploy and returns an AbortSignal', () => {
    const signal = registerDeploy('deploy-1');
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);
    expect(_registrySize()).toBe(1);
  });

  it('requestCancel on registered deploy aborts the signal and returns true', () => {
    const signal = registerDeploy('deploy-1');
    expect(wasCancelRequested('deploy-1')).toBe(false);

    const result = requestCancel('deploy-1');
    expect(result).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(wasCancelRequested('deploy-1')).toBe(true);
  });

  it('markUncancellable prevents cancel and does not abort', () => {
    const signal = registerDeploy('deploy-1');
    markUncancellable('deploy-1');

    const result = requestCancel('deploy-1');
    expect(result).toBe(false);
    expect(signal.aborted).toBe(false);
    expect(wasCancelRequested('deploy-1')).toBe(false);
  });

  it('requestCancel on unknown id returns false', () => {
    const result = requestCancel('unknown-deploy');
    expect(result).toBe(false);
  });

  it('double requestCancel is harmless (second also returns true, aborted stays)', () => {
    const signal = registerDeploy('deploy-1');

    const first = requestCancel('deploy-1');
    expect(first).toBe(true);
    expect(signal.aborted).toBe(true);

    const second = requestCancel('deploy-1');
    expect(second).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(wasCancelRequested('deploy-1')).toBe(true);
  });

  it('wasCancelRequested is false before cancel, true after', () => {
    registerDeploy('deploy-1');
    expect(wasCancelRequested('deploy-1')).toBe(false);

    requestCancel('deploy-1');
    expect(wasCancelRequested('deploy-1')).toBe(true);
  });

  it('wasCancelRequested is true even after markUncancellable if cancel happened first', () => {
    registerDeploy('deploy-1');
    requestCancel('deploy-1');

    markUncancellable('deploy-1');
    expect(wasCancelRequested('deploy-1')).toBe(true);
  });

  it('unregister removes deploy from registry and resets state', () => {
    registerDeploy('deploy-1');
    requestCancel('deploy-1');

    expect(_registrySize()).toBe(1);
    expect(wasCancelRequested('deploy-1')).toBe(true);

    unregisterDeploy('deploy-1');

    expect(_registrySize()).toBe(0);
    expect(requestCancel('deploy-1')).toBe(false);
    expect(wasCancelRequested('deploy-1')).toBe(false);
  });

  it('unregister is harmless on unknown id', () => {
    expect(() => unregisterDeploy('unknown-deploy')).not.toThrow();
    expect(_registrySize()).toBe(0);
  });

  it('markUncancellable is idempotent', () => {
    const signal = registerDeploy('deploy-1');

    markUncancellable('deploy-1');
    expect(requestCancel('deploy-1')).toBe(false);

    markUncancellable('deploy-1');
    expect(requestCancel('deploy-1')).toBe(false);
    expect(signal.aborted).toBe(false);
  });

  it('can register and operate on multiple deploys independently', () => {
    const signal1 = registerDeploy('deploy-1');
    const signal2 = registerDeploy('deploy-2');
    const signal3 = registerDeploy('deploy-3');

    expect(_registrySize()).toBe(3);

    requestCancel('deploy-1');
    expect(signal1.aborted).toBe(true);
    expect(signal2.aborted).toBe(false);
    expect(signal3.aborted).toBe(false);

    markUncancellable('deploy-2');
    expect(requestCancel('deploy-2')).toBe(false);

    const cancel3Result = requestCancel('deploy-3');
    expect(cancel3Result).toBe(true);
    expect(signal3.aborted).toBe(true);

    unregisterDeploy('deploy-1');
    expect(_registrySize()).toBe(2);
  });

  it('double register on same id aborts old signal and creates fresh entry', () => {
    const oldSignal = registerDeploy('deploy-1');
    expect(oldSignal.aborted).toBe(false);

    const newSignal = registerDeploy('deploy-1');
    expect(oldSignal.aborted).toBe(true);
    expect(newSignal.aborted).toBe(false);
    expect(_registrySize()).toBe(1);

    // requestCancel affects the new signal, not the old one
    requestCancel('deploy-1');
    expect(newSignal.aborted).toBe(true);
  });

  it('stale handler unregisterDeploy with old signal does not delete live entry', () => {
    const oldSignal = registerDeploy('deploy-1');
    const newSignal = registerDeploy('deploy-1');

    // Simulate a stale handler calling unregisterDeploy with the old signal
    unregisterDeploy('deploy-1', oldSignal);

    // Entry should still exist (the new one)
    expect(_registrySize()).toBe(1);
    expect(requestCancel('deploy-1')).toBe(true);
    expect(newSignal.aborted).toBe(true);
  });

  it('live handler unregisterDeploy with current signal deletes entry', () => {
    registerDeploy('deploy-1');
    const signal2 = registerDeploy('deploy-1');

    // Live handler deletes with the current signal
    unregisterDeploy('deploy-1', signal2);

    expect(_registrySize()).toBe(0);
    expect(requestCancel('deploy-1')).toBe(false);
  });

  it('unregisterDeploy with wrong signal is a no-op', () => {
    registerDeploy('deploy-1');
    const fakeSignal = new AbortController().signal;

    unregisterDeploy('deploy-1', fakeSignal);

    expect(_registrySize()).toBe(1);
    expect(requestCancel('deploy-1')).toBe(true);
  });

  // Review finding F1b (task П2): a caller holding a signal must be able to
  // tell "the user cancelled THIS deployment" apart from "a fresh handler
  // superseded me" — both abort the same signal, but only the first should
  // ever trigger something as destructive as killing the build's processes.
  describe('abort reason (CANCEL_REASON_USER vs CANCEL_REASON_SUPERSEDED)', () => {
    it('requestCancel aborts with CANCEL_REASON_USER', () => {
      const signal = registerDeploy('deploy-1');
      requestCancel('deploy-1');
      expect(signal.aborted).toBe(true);
      expect(signal.reason).toBe(CANCEL_REASON_USER);
    });

    it('registerDeploy superseding a stale handler aborts the OLD signal with CANCEL_REASON_SUPERSEDED, not CANCEL_REASON_USER', () => {
      const oldSignal = registerDeploy('deploy-1');
      const newSignal = registerDeploy('deploy-1'); // simulates lease-sweep re-dispatch

      expect(oldSignal.aborted).toBe(true);
      expect(oldSignal.reason).toBe(CANCEL_REASON_SUPERSEDED);
      expect(oldSignal.reason).not.toBe(CANCEL_REASON_USER);
      // The new (live) handler's signal is untouched by the supersession.
      expect(newSignal.aborted).toBe(false);
    });

    it('a stale (superseded) handler and a genuinely user-cancelled handler are distinguishable by reason alone', () => {
      // Stale handler: superseded, never actually cancelled by the user.
      const staleSignal = registerDeploy('deploy-1');
      registerDeploy('deploy-1'); // supersedes staleSignal
      expect(staleSignal.reason).toBe(CANCEL_REASON_SUPERSEDED);

      // A DIFFERENT, live deployment that the user actually cancels.
      const liveSignal = registerDeploy('deploy-2');
      requestCancel('deploy-2');
      expect(liveSignal.reason).toBe(CANCEL_REASON_USER);

      // A caller gating a destructive action on `reason === CANCEL_REASON_USER`
      // acts on liveSignal but never on staleSignal.
      expect(staleSignal.reason === CANCEL_REASON_USER).toBe(false);
      expect(liveSignal.reason === CANCEL_REASON_USER).toBe(true);
    });
  });
});
