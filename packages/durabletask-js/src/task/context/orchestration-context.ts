// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { ParentOrchestrationInstance } from "../../types/parent-orchestration-instance.type";
import { TActivity } from "../../types/activity.type";
import { TOrchestrator } from "../../types/orchestrator.type";
import { Logger } from "../../types/logger.type";
import { ReplaySafeLogger } from "../../types/replay-safe-logger";
import { TaskOptions, SubOrchestrationOptions } from "../options";
import { Task } from "../task";
import { TimerTask } from "../timer-task";
import { OrchestrationEntityFeature } from "../../entities/orchestration-entity-feature";
import { compareVersions } from "../../utils/versioning.util";

/** An external event wait. Custom contexts that return a plain Task need not support cancellation. */
export interface ExternalEventTask<T> extends Task<T> {
  /** Whether this wait was canceled explicitly or by its timeout. */
  readonly isCanceled?: boolean;

  /**
   * Returns true if this wait was pending and is now canceled, false if already complete.
   * A canceled wait is complete but not failed. Yielding it or reading its result
   * throws TaskCancelledError. Other waits for the same name are unaffected.
   */
  cancel?(): boolean;
}

export abstract class OrchestrationContext {
  /**
   * Gets the logical name used to schedule the current orchestration.
   *
   * This is the name recorded in orchestration history, preserving aliases and case,
   * not necessarily the JavaScript function name. It remains the same during replay.
   *
   * @returns {string} The logical name of the currently executing orchestration.
   */
  abstract get name(): string;

  /**
   * The instance ID of the currently executing orchestration.
   *
   * The instance ID is generated and fixed when the orchestrator function is scheduled. It can be either auto-generated, in which
   * case it is a GUID, or it can be user-specified with any format.
   *
   * @returns {string} The instance ID of the currently executing orchestration.
   */
  abstract get instanceId(): string;

  /**
   * The immediate source instance ID from which this orchestration was cloned by restart.
   *
   * This read-only lineage is independent of {@link parent}; sub-orchestrations do not
   * inherit their parent's clone lineage. It is available during replay when supplied
   * by the backend. Missing or null metadata returns `undefined`; strings are preserved
   * verbatim, including empty strings. Backend support and metadata persistence are required.
   * The default implementation returns `undefined` so existing subclasses need no override.
   */
  get sourceInstanceId(): string | undefined {
    return undefined;
  }

  /**
   * Gets the parent orchestration instance, or `undefined` if this is not a sub-orchestration.
   *
   * This property is useful for determining if the current orchestration was started by another
   * orchestration (i.e., it's a sub-orchestration) and for accessing details about the parent.
   *
   * @returns {ParentOrchestrationInstance | undefined} The parent orchestration details, or `undefined` if this is a top-level orchestration.
   */
  abstract get parent(): ParentOrchestrationInstance | undefined;

  /**
   * Get the current date/time as UTC
   *
   * @returns {Date} The current timestamp in a way that is safe for use by orchestrator functions
   */
  abstract get currentUtcDateTime(): Date;

  /**
   * Get the value indicating whether the orchestrator is replaying from history.
   *
   * This property is useful when there is logic that needs to run only when
   * the orchestrator function is _not_ replaying. For example, certain
   * types of application logging may become too noisy when duplicated as
   * part of orchestrator function replay. The orchestrator code could check
   * to see whether the function is being replayed and then issue the log
   * statements when this value is `false`.
   *
   * @returns {boolean} `true` if the orchestrator function is replaying from history; otherwise, `false`.
   */
  abstract get isReplaying(): boolean;

  /**
   * Gets the entity feature for interacting with durable entities.
   *
   * @returns {OrchestrationEntityFeature} The entity feature for signaling entities.
   *
   * @remarks
   * Use this property to signal entities from within an orchestration.
   * Signaling is a one-way (fire-and-forget) operation.
   */
  abstract get entities(): OrchestrationEntityFeature;

  /**
   * Gets the version of the current orchestration instance.
   *
   * The version is set when the orchestration instance is created via the client's
   * scheduleNewOrchestration method using StartOrchestrationOptions.version.
   * If no version was specified, this returns an empty string.
   *
   * @returns {string} The version of the current orchestration instance.
   */
  abstract get version(): string;

  /**
   * Compares the current orchestration version to the specified version.
   *
   * This method uses semantic versioning comparison when both versions are valid
   * semantic versions, and falls back to lexicographic comparison otherwise.
   *
   * @remarks
   * - If both versions are empty, this returns 0 (equal).
   * - An empty context version is considered less than a defined version.
   * - An empty parameter version is considered less than a defined context version.
   *
   * @param {string} version The version to compare against.
   * @returns {number} A negative number if context version < parameter version,
   *                   zero if equal, positive if context version > parameter version.
   *
   * @example
   * ```typescript
   * const orchestrator: TOrchestrator = async function* (ctx, input) {
   *   if (ctx.compareVersionTo("2.0.0") >= 0) {
   *     // This orchestration is version 2.0.0 or newer
   *     yield ctx.callActivity(newFeature, input);
   *   }
   * };
   * ```
   */
  compareVersionTo(version: string): number {
    return compareVersions(this.version, version);
  }

  /**
   * Create a timer task that will fire at a specified time.
   *
   * @remarks
   * This abstract method is implemented only by the SDK's own orchestration
   * context (`RuntimeOrchestrationContext`); orchestrator code consumes a context
   * instance and does not subclass it. The return type is the concrete
   * {@link TimerTask} (which is a `Task`) so callers can cancel the timer — this
   * narrowing is safe for all callers.
   *
   * @param {Date | number} fireAt The time at which the timer should fire.
   * @returns {TimerTask} A cancellable Durable Timer task that schedules the timer to wake up the orchestrator
   */
  abstract createTimer(fireAt: Date | number): TimerTask;

  /**
   * Schedule an activity for execution.
   *
   * @param {TActivity} activity The activity function to call.
   * @param {TInput} input The JSON-serializable input value for the activity function.
   * @param {TaskOptions} options Optional options to control the behavior of the activity execution, including retry policies.
   *
   * @returns {Task<TOutput>} A Durable Task that completes when the activity function completes.
   */
  abstract callActivity<TInput, TOutput>(
    activity: TActivity<TInput, TOutput> | string,
    input?: TInput,
    options?: TaskOptions,
  ): Task<TOutput>;

  /**
   * Schedule sub-orchestrator function for execution.
   *
   * @param orchestrator A reference to the orchestrator function to call.
   * @param input The JSON-serializable input value for the orchestrator function.
   * @param options Optional options to control the behavior of the sub-orchestration, including retry policies and instance ID.
   *
   * @returns {Task<TOutput>} A Durable Task that completes when the sub-orchestrator function completes.
   */
  abstract callSubOrchestrator<TInput, TOutput>(
    orchestrator: TOrchestrator | string,
    input?: TInput,
    options?: SubOrchestrationOptions,
  ): Task<TOutput>;

  /**
   * Wait for an external event, ignoring case. Buffered messages are delivered oldest
   * first. If several waits are pending for the same name, the newest receives the next event.
   *
   * `whenAny` leaves losing waits active. Reuse or explicitly cancel a wait you no
   * longer need. SDK contexts support cancellation and timeouts; custom contexts
   * implementing only the one-argument method may not.
   *
   * @param name The name of the event to wait for.
   * @param timeout Optional number of seconds or deadline, as for `createTimer`.
   * If the durable timer fires first, yielding the wait throws TaskCancelledError.
   * @returns The task that receives the event payload.
   */
  abstract waitForExternalEvent(name: string, timeout?: number | Date): ExternalEventTask<any>;

  /**
   * Continue the orchestration execution as a new instance
   *
   * With saveEvents=true, unconsumed external events carry over in the order the worker
   * received them across all event names. This includes events later in the same work
   * item, even if the previous execution registered a listener. Events consumed before
   * this call are not carried over.
   *
   * @param newInput {any} The new input to use for the new orchestration instance.
   * @param saveEvents {boolean} A flag indicating whether to add any unprocessed external events in the new orchestration history.
   * @param newVersion {string} The optional version to use for the new orchestration instance.
   */
  abstract continueAsNew(newInput: any, saveEvents: boolean, newVersion?: string): void;

  /**
   * Sets a custom status value for the current orchestration instance.
   *
   * The custom status value is serialized and stored in orchestration state and will
   * be made available to the orchestration status query APIs. The serialized value
   * must not exceed 16 KB of UTF-16 encoded text.
   *
   * @param {any} customStatus A JSON-serializable value to assign as the custom status, or `null`/`undefined` to clear it.
   */
  abstract setCustomStatus(customStatus: any): void;

  /**
   * Sends an event to another orchestration instance.
   *
   * The target orchestration can handle the sent event using the `waitForExternalEvent()` method.
   * If the target orchestration doesn't exist or has completed, the event will be silently dropped.
   *
   * @param {string} instanceId The ID of the orchestration instance to send the event to.
   * @param {string} eventName The name of the event. Event names are case-insensitive.
   * @param {any} eventData The JSON-serializable payload of the event.
   */
  abstract sendEvent(instanceId: string, eventName: string, eventData?: any): void;

  /**
   * Creates a new UUID that is safe for replay within an orchestration.
   *
   * This method generates a deterministic UUID v5 using the algorithm from RFC 4122 §4.3.
   * The name input used to generate this value is a combination of the orchestration instance ID,
   * the current UTC datetime, and an internally managed sequence counter.
   *
   * Use this method instead of random UUID generators (like `crypto.randomUUID()`) to ensure
   * deterministic execution during orchestration replay.
   *
   * @returns {string} A new deterministic UUID string.
   */
  abstract newGuid(): string;

  /**
   * Creates a replay-safe logger that only writes logs when the orchestrator is not replaying.
   *
   * During orchestration replay, history events are re-processed to rebuild state.
   * This can cause duplicate log entries if not handled properly. The returned logger
   * wraps the provided logger and automatically suppresses log output during replay,
   * ensuring that logs are only written once when the orchestration is making forward progress.
   *
   * @param {Logger} logger The underlying logger to wrap.
   * @returns {Logger} A replay-safe logger instance.
   *
   * @example
   * ```typescript
   * const orchestrator: TOrchestrator = async function* (ctx, input) {
   *   const logger = ctx.createReplaySafeLogger(myLogger);
   *   logger.info("This will only be logged once, not during replay");
   *   yield ctx.callActivity(myActivity, input);
   * };
   * ```
   */
  createReplaySafeLogger(logger: Logger): Logger {
    return new ReplaySafeLogger(this, logger);
  }
}
