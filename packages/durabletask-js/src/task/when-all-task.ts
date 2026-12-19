// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { ExternalEventWait } from "./cancellable-task";
import { CompositeTask } from "./composite-task";
import { TaskCancelledError } from "./exception/task-cancelled-error";
import { Task } from "./task";

/** Event cancellation travels through groups and yields. Timer and custom task result errors still throw. */
export function hasEventCancellation(task: Task<unknown>): boolean {
  return (task instanceof ExternalEventWait || task instanceof WhenAllTask) && task.isCanceled;
}

/**
 * A task that completes when all of its child tasks complete
 */
export class WhenAllTask<T> extends CompositeTask<T[]> {
  // super() can already have observed a canceled child. Don't initialize over it.
  declare private _isCanceled?: boolean;

  constructor(tasks: Task<T>[]) {
    super(tasks);

    // Note: Do NOT re-initialize _completedTasks here.
    // CompositeTask's constructor already initializes it to 0 and then
    // processes pre-completed children via onChildCompleted(), which
    // increments the counter. Re-initializing would wipe out that count
    // and cause the task to hang when some children are already complete.

    // An empty task list should complete immediately with an empty result
    if (tasks.length === 0) {
      this._result = [] as T[];
      this._isComplete = true;
    }
  }

  pendingTasks(): number {
    return this._tasks.length - this._completedTasks;
  }

  /** True after all children finish if an event wait was canceled and no child failed. */
  get isCanceled(): boolean {
    return this._isCanceled === true;
  }

  override getResult(): T[] {
    if (this.isCanceled) {
      throw new TaskCancelledError();
    }
    const result = super.getResult();
    // A child result read can throw after completion is set but before the array is assigned.
    if (result === undefined) {
      throw new Error("whenAll completed without a result because child result collection failed");
    }
    return result;
  }

  onChildCompleted(task: Task<any>): void {
    const occurrences = this._pendingChildren.get(task);
    if (this._isComplete || occurrences === undefined) {
      // Already completed (all children done). Ignore subsequent child completions.
      return;
    }

    this._pendingChildren.delete(task);
    this._completedTasks += occurrences;

    // Wait-all: a failing child does not complete the whenAll early; we wait until every child
    // is terminal. This prevents a later failing sibling's TaskFailed from being dropped against
    // an already-terminal instance (issue #301).
    //
    // Set _exception only at completion so isFailed and isComplete flip together — otherwise
    // resume() (which checks isFailed before isComplete) would throw into the generator before
    // the other siblings finish, re-introducing fail-fast.
    if (this._completedTasks == this._tasks.length) {
      this._isComplete = true;

      const failures = this._tasks.filter((child) => child.isFailed).map((child) => child.getException());

      if (failures.length > 0) {
        // Aggregate all child failures into an AggregateError. The message inlines every child
        // message because newFailureDetails() serializes only e.message (not .errors), so an
        // uncaught whenAll failure would otherwise lose per-child detail.
        const inlined = failures.map((f) => (f instanceof Error ? f.message : String(f))).join("; ");
        this._exception = new AggregateError(
          failures,
          `${failures.length} of ${this._tasks.length} tasks in the whenAll failed: ${inlined}`,
        );
      } else if (this._tasks.some(hasEventCancellation)) {
        // Reading a canceled result here would throw in a sibling's completion callback
        // and strand any other groups waiting for this one.
        this._isCanceled = true;
      } else {
        this._result = this._tasks.map((child) => child.getResult());
      }

      this.notifyParents();
    }
  }

  get completedTasks(): number {
    return this._completedTasks;
  }
}
