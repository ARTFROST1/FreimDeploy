/**
 * Exit code that means "restart me on purpose".
 *
 * The unit declares `Restart=on-failure`, which does NOT restart a clean exit —
 * so the restore path, which exited with 0 and expected to come back, left the
 * panel dead while the UI reported a restart. Rather than loosen the unit to
 * `Restart=always` (which would also mask real crash loops), we pick a code the
 * unit forces a restart for. Keep this in sync with `RestartForceExitStatus=`
 * in scripts/dist/frostdeploy.service — the only unit that ships; the test in
 * routes/__tests__/restart-contract.test.ts enforces that.
 */
export const RESTART_EXIT_CODE = 42;

/**
 * Exit with the restart code after the current response has been flushed.
 *
 * Deliberately NOT `.unref()`ed. An unref'd timer does not hold the event loop
 * open, so this only ever fired because the listening socket happened to keep
 * the loop alive; the day the loop empties first — a shutdown path, a future
 * refactor — node would exit with code 0 instead, which is exactly the bug this
 * whole mechanism exists to fix (a clean exit that `Restart=on-failure` does
 * not restart). The rule "both timers must be unref'd" belongs to the backup
 * schedulers, which must never keep the process alive; it is wrong here, where
 * a 500ms timer keeping the loop alive is the entire point.
 */
export function requestRestart(delayMs = 500): void {
  setTimeout(() => process.exit(RESTART_EXIT_CODE), delayMs);
}
