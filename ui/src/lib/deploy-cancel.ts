/**
 * Шаг в том виде, в каком его отдаёт полоса деплой-консоли
 * (`ui/src/lib/deploy-steps.ts`). Структурный тип, а не `DeployStepInfo`:
 * полоса умеет показывать условный шаг `migrate`, которого в `DeployStep`
 * может ещё не быть, а решение «можно ли отменить» от имени типа не зависит.
 */
export interface CancellableStep {
  step: string;
  status: string;
}

/** Statuses where a deploy is still in flight and could in principle be cancelled. */
const CANCELLABLE_STATUSES = new Set(['queued', 'building', 'deploying']);

/**
 * Step names that begin AT or AFTER the pipeline's point of no return (server
 * side: deploy-pipeline.ts's `pointOfNoReturn()`, placed right after the
 * `env` step, before `activateRelease` runs). Once one of these has started,
 * the live site is being swapped — aborting mid-flight would leave the
 * project half-deployed, so the server itself refuses to cancel past this
 * point (`markUncancellable` → 409 TOO_LATE). This mirrors that rule
 * client-side so the button disappears before the round trip, not after a
 * failed request.
 *
 * `restart` is the step name used both for a single-service node/python
 * deploy AND for the whole multi-service pipeline (all services activate
 * together inside one `restart` step). The single-service STATIC branch has
 * no `restart` step — it activates inside a step literally named `activate`
 * — but that name isn't part of the shared `DeployStep` union and
 * `buildDeployStepStrip()` (`ui/src/lib/deploy-steps.ts`) drops any step event
 * whose name is neither one of the always-present `ALWAYS_STEPS` nor a known
 * conditional one, so an `activate` entry here would be dead code: it can never actually appear in the `steps` array this function
 * receives. `healthcheck` stands in for it instead — verified (M1 review
 * round) to never fire before the point of no return in any of the three
 * pipeline branches (multi, single-service node/python, single-service
 * static all run `env` → point of no return → activation → healthcheck, in
 * that order), and it IS one of the 7 canonical steps, so it reliably reaches
 * this array. Per-service healthcheck events are already filtered out
 * upstream (`buildDeployStepStrip` only folds in `!e.service` project-level
 * events), so
 * this only ever reacts to the real project-level healthcheck.
 *
 * `migrate` (spec docs/superpowers/specs/2026-09-02-db-migrations-design.md
 * §3.5) — точка невозврата переехала на позицию ПЕРЕД ним: убитый на полпути
 * миграционный процесс оставляет урон, которого откат релиза не лечит, и
 * сервер отвечает на отмену «поздно». Шаг эмитится только у проектов,
 * объявивших `run.migrate`, поэтому у остальных эта запись просто никогда не
 * встречается в массиве — правило чисто аддитивное.
 */
const POINT_OF_NO_RETURN_STEPS = new Set(['migrate', 'restart', 'healthcheck']);

/** Step statuses that mean "at or past" that step, not merely queued behind it. */
const STARTED_STATUSES = new Set(['running', 'success']);

/**
 * Pure visibility rule for the "Отменить деплой" button (Task 5, deploy
 * cancellation). Kept out of deploy-console.tsx so every status × step
 * combination can be pinned by a unit test instead of only exercised by hand
 * through the SSE console.
 *
 * True only when the deploy is still in a cancellable status AND neither
 * `restart` nor `healthcheck` has started (running or already succeeded) — a
 * step reported merely `pending` or one that later `failed` does not, by
 * itself, block cancellation (only actually starting one of them does).
 */
export function canCancel(status: string | undefined, steps: readonly CancellableStep[]): boolean {
  if (!status || !CANCELLABLE_STATUSES.has(status)) return false;
  return !steps.some((s) => POINT_OF_NO_RETURN_STEPS.has(s.step) && STARTED_STATUSES.has(s.status));
}
