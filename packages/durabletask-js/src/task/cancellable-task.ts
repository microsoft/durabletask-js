// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { CompletableTask } from "./completable-task";
import { TaskCancelledError } from "./exception/task-cancelled-error";

/** A task the orchestrator can explicitly stop waiting for. */
export class CancellableTask<T> extends CompletableTask<T> {
  private _cancelHandler?: () => void;
  private _isCanceled = false;

  get isCanceled(): boolean {
    return this._isCanceled;
  }

  override get result(): T | undefined {
    return this.isComplete && !this.isFailed ? this.getResult() : undefined;
  }

  override getResult(): T {
    if (this._isCanceled) {
      throw new TaskCancelledError();
    }
    return super.getResult();
  }

  /** @internal Registers the context cleanup to run before cancellation. */
  setCancelHandler(handler: () => void): void {
    this._cancelHandler = handler;
  }

  protected override notifyParents(): void {
    // Keeping a completed task for its result should not retain the orchestration context.
    this._cancelHandler = undefined;
    super.notifyParents();
  }

  /**
   * Marks this task complete and canceled, but not failed. Reading its result
   * then throws {@link TaskCancelledError}, including during whenAll collection.
   * @returns true if cancellation was applied; false if already terminal.
   * @throws If the cancel handler or a parent completion callback throws.
   */
  cancel(): boolean {
    if (this._isComplete) {
      return false;
    }

    this._cancelHandler?.();
    this._isCanceled = true;
    this._isComplete = true;
    this.notifyParents();
    return true;
  }
}
