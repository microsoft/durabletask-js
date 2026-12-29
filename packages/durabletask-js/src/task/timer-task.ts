// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { CancellableTask } from "./cancellable-task";

/**
 * A durable timer task returned by `OrchestrationContext.createTimer`.
 *
 * In addition to the normal {@link Task} surface, a `TimerTask` can be
 * canceled. Canceling is the classic "timeout vs. work" pattern: when a racing
 * task wins (e.g. via `whenAny`), the losing timeout timer is canceled so the
 * orchestration is no longer waiting on it.
 *
 * Canceling removes a pending `CreateTimer` action if it has not yet been
 * dispatched. Otherwise the orchestrator stops waiting and ignores a late
 * `TimerFired` event. The backend timer is reaped when the orchestration completes.
 *
 * @example Cancel the loser of a race
 * ```typescript
 * import { whenAny } from "@microsoft/durabletask-js";
 *
 * const timeoutTask = context.createTimer(expirationDate);
 * const workTask = context.callActivity("DoWork");
 * const winner = yield whenAny([timeoutTask, workTask]);
 * if (winner === workTask && !timeoutTask.isCompleted) {
 *   timeoutTask.cancel();
 * }
 * ```
 */
export class TimerTask extends CancellableTask<undefined> {
  /** The timer result, or an exception if pending, failed, or canceled. */
  override get result(): undefined {
    return this.getResult();
  }
}
