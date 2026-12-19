// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { createHash } from "crypto";
import { getName } from "../task";
import { OrchestrationContext } from "../task/context/orchestration-context";
import { ParentOrchestrationInstance } from "../types/parent-orchestration-instance.type";
import * as pb from "../proto/orchestrator_service_pb";
import * as ph from "../utils/pb-helper.util";
import { ExternalEventWait } from "../task/cancellable-task";
import { CompletableTask } from "../task/completable-task";
import { TaskCancelledError } from "../task/exception/task-cancelled-error";
import { hasEventCancellation } from "../task/when-all-task";
import { RetryTaskBase, RetryTaskType } from "../task/retry-task-base";
import { RetryableTask } from "../task/retryable-task";
import { RetryHandlerTask } from "../task/retry-handler-task";
import { RetryTimerTask } from "../task/retry-timer-task";
import { TimerTask } from "../task/timer-task";
import { TaskOptions, SubOrchestrationOptions, isRetryPolicy, isRetryHandler } from "../task/options";
import { toAsyncRetryHandler } from "../task/retry/retry-handler";
import { TActivity } from "../types/activity.type";
import { TOrchestrator, TOrchestratorGenerator } from "../types/orchestrator.type";
import { Task } from "../task/task";
import { StopIterationError } from "./exception/stop-iteration-error";
import { mapToRecord } from "../utils/tags.util";

import {
  OrchestrationEntityFeature,
  CriticalSectionInfo,
  LockHandle,
} from "../entities/orchestration-entity-feature";
import { EntityInstanceId } from "../entities/entity-instance-id";
import { SignalEntityOptions, CallEntityOptions } from "../entities/signal-entity-options";
import { OrchestrationStateError } from "../task/exception/orchestration-state-error";
import { resolveMaximumTimerInterval } from "./timer-interval";

interface BufferedExternalEvent {
  readonly name: string;
  readonly value: unknown;
}

export class RuntimeOrchestrationContext extends OrchestrationContext {
  _generator?: TOrchestratorGenerator;
  _previousTask?: Task<any>;
  _isReplaying: boolean;
  _isComplete: boolean;
  _result: any;
  _pendingActions: Record<number, pb.OrchestratorAction>;
  _pendingTasks: Record<number, CompletableTask<any>>;
  _sequenceNumber: number;
  _newGuidCounter: number;
  _currentUtcDatetime: Date;
  _instanceId: string;
  _name: string;
  _executionId: string = "";
  _version: string;
  _parent?: ParentOrchestrationInstance;
  _completionStatus?: pb.OrchestrationStatus;
  _pendingEvents: Record<string, CompletableTask<any>[]>;
  _newInput?: any;
  _saveEvents: boolean;
  _newVersion?: string;
  _customStatus?: string;
  _entityFeature: RuntimeOrchestrationEntityFeature;
  private readonly _maximumTimerIntervalMs: number | null;
  private readonly _longTimers = new Map<CompletableTask<any>, number>();
  private readonly _bufferedEventsByName: Record<string, BufferedExternalEvent[]>;
  private readonly _bufferedEventsInOrder = new Set<BufferedExternalEvent>();

  constructor(
    instanceId: string,
    maximumTimerIntervalMs?: number | null,
    private readonly _defaultVersion?: string,
    private readonly _sourceInstanceId?: string,
  ) {
    super();
    this._maximumTimerIntervalMs = resolveMaximumTimerInterval(maximumTimerIntervalMs);

    this._generator = undefined;
    this._isReplaying = true;
    this._isComplete = false;
    this._result = undefined;
    this._pendingActions = {};
    this._pendingTasks = {};
    this._sequenceNumber = 0;
    this._newGuidCounter = 0;
    this._currentUtcDatetime = new Date(1000, 0, 1);
    this._instanceId = instanceId;
    this._name = "";
    this._version = "";
    this._parent = undefined;
    this._completionStatus = undefined;
    // Event names must not resolve inherited object properties.
    this._bufferedEventsByName = Object.create(null);
    this._pendingEvents = Object.create(null);
    this._newInput = undefined;
    this._saveEvents = false;
    this._newVersion = undefined;
    this._customStatus = undefined;
    this._entityFeature = new RuntimeOrchestrationEntityFeature(this);
  }

  /** The recorded logical name, or an empty string before execution history initializes the context. */
  get name(): string {
    return this._name;
  }

  get instanceId(): string {
    return this._instanceId;
  }

  get sourceInstanceId(): string | undefined {
    return this._sourceInstanceId;
  }

  get entities(): OrchestrationEntityFeature {
    return this._entityFeature;
  }

  get parent(): ParentOrchestrationInstance | undefined {
    return this._parent;
  }

  get currentUtcDateTime(): Date {
    return this._currentUtcDatetime;
  }

  get isReplaying(): boolean {
    return this._isReplaying;
  }

  get version(): string {
    return this._version;
  }

  /**
   * This is the main entry point for the orchestrator. It will run the generator
   * and return the first task to be executed. It is typically executed from the
   * orchestrator executor.
   *
   * @param generator
   */
  async run(generator: TOrchestratorGenerator) {
    this._generator = generator;

    // Start the generator
    const { value, done } = await this._generator.next();

    // if the generator finished, complete the orchestration.
    if (done) {
      this.setComplete(value, pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
      return;
    }

    if (!(value instanceof Task)) {
      throw new Error("The orchestrator generator yielded a non-Task object");
    }

    this._previousTask = value;

    // If the yielded task is already complete (e.g., whenAll with an empty array),
    // resume immediately so the generator can continue.
    if (this._previousTask.isComplete) {
      await this.resume();
    }
  }

  async resume() {
    // Don't resume if the orchestration is already complete
    if (this._isComplete) {
      return;
    }

    // This is never expected unless maybe there's an issue with the history
    if (!this._generator) {
      throw new Error("The orchestrator generator is not initialized! Was the orchestration history corrupted?");
    }

    // We can resume the generator only if the previously yielded task
    // has reached a completed state. The only time this won't be the
    // case is if the user yielded on a WhenAll task and there are still
    // outstanding child tasks that need to be completed.
    if (this._previousTask) {
      if (this._previousTask.isFailed) {
        // Raise the failure as an exception to the generator. The orchestrator can then either
        // handle the exception or allow it to fail the orchestration.
        const throwResult = await this._generator.throw(this._previousTask._exception);

        // If the generator caught the exception and completed, signal completion
        if (throwResult.done) {
          throw new StopIterationError(throwResult.value);
        }

        // If the generator yielded a new task after catching the exception
        if (throwResult.value instanceof Task) {
          this._previousTask = throwResult.value;
          // If the new task is already complete, continue processing
          if (this._previousTask.isComplete) {
            await this.resume();
          }
          return;
        }

        throw new Error("The orchestrator generator yielded a non-Task object");
      } else if (this._previousTask.isComplete) {
        while (true) {
          const previous: Task<unknown> = this._previousTask;
          const { done, value } = hasEventCancellation(previous)
            ? await this._generator.throw(new TaskCancelledError())
            : await this._generator.next(previous.getResult());

          // If we are done, raise StopIteration
          if (done) {
            throw new StopIterationError(value);
          }

          if (!(value instanceof Task)) {
            throw new Error("The orchestrator generator yielded a non-Task object");
          }

          this._previousTask = value;

          // If a completed task was returned, then we can keep running the generator function.
          // TODO: What about the done from the generator?
          if (!this._previousTask.isComplete) {
            break;
          }

          // If the immediately-complete task is FAILED (e.g., a WhenAll with a
          // pre-failed child), we must exit this success-path loop and handle it
          // through the isFailed branch so the exception is thrown into the generator.
          if (this._previousTask.isFailed) {
            await this.resume();
            return;
          }
        }
      }
    }
  }

  setComplete(result: any, status: pb.OrchestrationStatus, isResultEncoded: boolean = false) {
    if (this._isComplete) {
      return;
    }

    this._isComplete = true;
    this._completionStatus = status;
    // Note: Do NOT clear pending actions here - fire-and-forget actions like sendEvent
    // must be preserved and returned alongside the complete action

    this._result = result;

    let resultJson;

    if (result !== undefined) {
      resultJson = isResultEncoded ? result : JSON.stringify(result);
    }

    const action = ph.newCompleteOrchestrationAction(this.nextSequenceNumber(), status, resultJson);
    this._pendingActions[action.getId()] = action;
  }

  setFailed(e: Error) {
    // If already complete, remove the previous completion action to prevent
    // duplicate completion actions in the response
    if (this._isComplete) {
      for (const [id, action] of Object.entries(this._pendingActions)) {
        if (action.hasCompleteorchestration()) {
          delete this._pendingActions[Number(id)];
          break;
        }
      }
    }

    this._isComplete = true;
    this._completionStatus = pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED;
    // Note: Do NOT clear pending actions here - fire-and-forget actions like sendEvent
    // must be preserved and returned alongside the complete action

    const action = ph.newCompleteOrchestrationAction(
      this.nextSequenceNumber(),
      pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED,
      undefined,
      ph.newFailureDetails(e),
    );
    this._pendingActions[action.getId()] = action;
  }

  setContinuedAsNew(newInput: any, saveEvents: boolean, newVersion?: string) {
    if (this._isComplete) {
      return;
    }

    this._isComplete = true;
    this._completionStatus = pb.OrchestrationStatus.ORCHESTRATION_STATUS_CONTINUED_AS_NEW;
    this._newInput = newInput;
    this._saveEvents = saveEvents;
    this._newVersion = newVersion;
  }

  getActions(): pb.OrchestratorAction[] {
    if (this._completionStatus === pb.OrchestrationStatus.ORCHESTRATION_STATUS_CONTINUED_AS_NEW) {
      const carryoverEvents = this._saveEvents
        ? Array.from(this._bufferedEventsInOrder, ({ name, value }) =>
            ph.newEventRaisedEvent(name, value !== undefined ? JSON.stringify(value) : undefined),
          )
        : null;

      const action = ph.newCompleteOrchestrationAction(
        this.nextSequenceNumber(),
        pb.OrchestrationStatus.ORCHESTRATION_STATUS_CONTINUED_AS_NEW,
        this._newInput !== undefined ? JSON.stringify(this._newInput) : undefined,
        undefined,
        carryoverEvents,
        this._newVersion,
      );

      // Include fire-and-forget actions (sendEvent, signalEntity, etc.) that were
      // scheduled before continueAsNew was called, consistent with setComplete/setFailed
      const allActions = Object.values(this._pendingActions);
      allActions.push(action);
      return allActions;
    }

    return Object.values(this._pendingActions);
  }

  nextSequenceNumber(): number {
    return ++this._sequenceNumber;
  }

  /**
   * Create a timer
   *
   * @param fireAt number Amount of seconds between now and when the timer should fire
   * @param fireAt Date The date when the timer should fire
   * @returns
   */
  createTimer(fireAt: number | Date): TimerTask {
    const id = this.nextSequenceNumber();

    let fireAtDate: Date;
    if (typeof fireAt === "number") {
      if (!Number.isFinite(fireAt)) {
        throw new Error(
          `createTimer requires a finite number (seconds) or a valid Date, but received ${String(fireAt)}`,
        );
      }
      fireAtDate = new Date(this._currentUtcDatetime.getTime() + fireAt * 1000);
    } else if (fireAt instanceof Date) {
      fireAtDate = fireAt;
    } else {
      throw new Error(
        `createTimer requires a finite number (seconds) or a valid Date, but received ${String(fireAt)}`,
      );
    }

    if (Number.isNaN(fireAtDate.getTime())) {
      throw new Error(
        "createTimer received or produced an invalid Date (NaN timestamp)",
      );
    }

    const timerTask = new TimerTask();
    this.scheduleTimer(timerTask, fireAtDate.getTime(), this._currentUtcDatetime.getTime(), id);
    return timerTask;
  }

  private scheduleTimer(
    task: CompletableTask<any>,
    finalFireAt: number,
    startTime: number,
    id = this.nextSequenceNumber(),
  ): void {
    const fireAt =
      this._maximumTimerIntervalMs !== null && this._maximumTimerIntervalMs > 0
        ? Math.min(finalFireAt, startTime + this._maximumTimerIntervalMs)
        : finalFireAt;
    if (fireAt < finalFireAt) {
      this._longTimers.set(task, finalFireAt);
    } else {
      this._longTimers.delete(task);
    }
    this._pendingActions[id] = ph.newCreateTimerAction(id, new Date(fireAt));
    this._pendingTasks[id] = task;
    if (task instanceof TimerTask) {
      // The logical task survives each segment; cancellation must target its current ID.
      task.setCancelHandler(() => {
        delete this._pendingActions[id];
        delete this._pendingTasks[id];
        this._longTimers.delete(task);
      });
    }
  }

  scheduleNextTimerSegment(task: CompletableTask<any>, fireAt: Date | undefined): boolean {
    const finalFireAt = this._longTimers.get(task);
    if (finalFireAt === undefined) {
      return false;
    }
    if (!fireAt || Number.isNaN(fireAt.getTime())) {
      throw new OrchestrationStateError("A segmented timer requires TimerFired.fireAt");
    }
    if (fireAt.getTime() < finalFireAt) {
      // Use the recorded deadline, not delivery time, so replay recreates identical segments.
      this.scheduleTimer(task, finalFireAt, fireAt.getTime());
      return true;
    }
    this._longTimers.delete(task);
    return false;
  }

  callActivity<TInput, TOutput>(
    activity: TActivity<TInput, TOutput> | string,
    input?: TInput | undefined,
    options?: TaskOptions,
  ): Task<TOutput> {
    const id = this.nextSequenceNumber();
    const name = typeof activity === "string" ? activity : getName(activity);
    const encodedInput = input !== undefined ? JSON.stringify(input) : undefined;
    const action = ph.newScheduleTaskAction(id, name, encodedInput, options?.tags, options?.version ?? this._version);
    this._pendingActions[action.getId()] = action;

    const task = this.createRetryTaskOrDefault<TOutput>(action, id, options, "activity");
    return task;
  }

  callSubOrchestrator<TInput, TOutput>(
    orchestrator: TOrchestrator | string,
    input?: TInput | undefined,
    options?: SubOrchestrationOptions,
  ): Task<TOutput> {
    let name;
    if (typeof orchestrator === "string") {
      name = orchestrator;
    } else {
      name = getName(orchestrator);
    }
    const id = this.nextSequenceNumber();

    // Get instance ID from options or generate a deterministic one
    let instanceId = options?.instanceId;

    // Derive a deterministic instance ID for the child: `${executionId}:${suffix}`. The inputs must
    // be replay-stable (re-derived identically on every work item) yet unique across continue-as-new
    // generations. The sequence number resets to 0 on every work item and the parent instance ID is
    // unchanged by continue-as-new, so those two alone repeat every generation — which caused
    // generation N+1 to re-derive generation N's child IDs and collide ("instance already exists")
    // the moment an orchestration did continue-as-new and then scheduled a default-ID
    // sub-orchestration (e.g. callHttp). The per-execution executionId is minted fresh on every
    // generation, so keying the ID on it makes it unique per generation.
    //
    // We deliberately DO NOT prepend the parent instance ID. Mirrors DurableTask.Core
    // TaskOrchestrationContext.cs:197 (`OrchestrationInstance.ExecutionId + ":" + id`), which omits
    // it for two reasons: (1) executionId is a globally-unique GUID, so the parent instance ID adds
    // no uniqueness — it is pure redundancy; (2) because each nesting level gets its own fresh
    // executionId, the ID stays constant-length at every depth (~37 chars). Prepending the parent
    // instance ID instead would concatenate every ancestor's ID, growing ~1+len(instanceId) chars per
    // level and exceeding the Durable Task Scheduler 100-character instance-ID limit at only ~2 levels
    // of nesting (e.g. a top-level orchestrator -> sub-orchestrator -> callHttp), silently breaking a
    // mainstream pattern on the server side (the limit is not enforced client-side).
    //
    // FALLBACK: if executionId is empty (a backend that does not populate it), fall back to the
    // legacy `${instanceId}:${suffix}` format. This re-exposes the cross-generation collision for
    // such backends, but that leaves them exactly as they are today (no regression), whereas
    // throwing would newly break working orchestrations.
    if (!instanceId) {
      const instanceIdSuffix = id.toString(16).padStart(4, "0");
      instanceId = this._executionId
        ? `${this._executionId}:${instanceIdSuffix}`
        : `${this._instanceId}:${instanceIdSuffix}`;
    }

    const encodedInput = input !== undefined ? JSON.stringify(input) : undefined;
    const action = ph.newCreateSubOrchestrationAction(
      id,
      name,
      instanceId,
      encodedInput,
      options?.tags,
      options?.version ?? this._defaultVersion ?? "",
    );
    this._pendingActions[action.getId()] = action;

    const task = this.createRetryTaskOrDefault<TOutput>(action, id, options, "subOrchestration");
    return task;
  }

  bufferExternalEvent(name: string, value: unknown): void {
    // Share one entry per arrival so a named wait removes exactly that occurrence, even for identical payloads.
    const event = { name, value };
    (this._bufferedEventsByName[name] ??= []).push(event);
    this._bufferedEventsInOrder.add(event);
  }

  waitForExternalEvent<T>(name: string, timeout?: number | Date): ExternalEventWait<T> {
    if (!name) {
      throw new Error("waitForExternalEvent: 'name' is required and cannot be empty.");
    }

    const eventName = name.toLowerCase();
    const timer = timeout === undefined ? undefined : this.createTimer(timeout);
    const externalEventTask = new ExternalEventWait<T>(timer);
    const eventList = this._bufferedEventsByName[eventName];
    const event = eventList?.shift();

    if (event) {
      this._bufferedEventsInOrder.delete(event);
      if (!eventList.length) {
        delete this._bufferedEventsByName[eventName];
      }

      externalEventTask.complete(event.value as T);
    } else {
      const taskList = (this._pendingEvents[eventName] ??= []);
      taskList.push(externalEventTask);
      externalEventTask.setCancelHandler(() => {
        const index = taskList.indexOf(externalEventTask);
        if (index < 0) {
          throw new OrchestrationStateError("The external event wait is no longer registered.");
        }
        taskList.splice(index, 1);
        if (taskList.length === 0) {
          delete this._pendingEvents[eventName];
        }
      });
    }

    return externalEventTask;
  }

  /**
   * Restarts the orchestration with fresh history, optionally carrying over unprocessed events
   * and assigning a new orchestration version.
   */
  continueAsNew(newInput: any, saveEvents: boolean = false, newVersion?: string) {
    if (this._isComplete) {
      return;
    }

    this.setContinuedAsNew(newInput, saveEvents, newVersion);
  }

  /**
   * Sets a custom status value for the current orchestration instance.
   *
   * The value is serialized eagerly via JSON.stringify so that serialization
   * errors surface inside the orchestrator execution (where they are caught
   * by the executor's try-catch) rather than after execution completes.
   */
  setCustomStatus(customStatus: any): void {
    if (customStatus === undefined || customStatus === null) {
      this._customStatus = undefined;
      return;
    }

    try {
      this._customStatus = JSON.stringify(customStatus);
    } catch (e) {
      throw new Error(
        `Custom status value is not JSON-serializable: ${e instanceof Error ? e.message : String(e)}`,
        { cause: e },
      );
    }
  }

  /**
   * Gets the encoded custom status value for the current orchestration instance.
   * This is used internally when building the orchestrator response.
   *
   * Returns the pre-serialized JSON string set by setCustomStatus().
   */
  getCustomStatus(): string | undefined {
    return this._customStatus;
  }

  /**
   * Sends an event to another orchestration instance.
   */
  sendEvent(instanceId: string, eventName: string, eventData?: any): void {
    if (!instanceId) {
      throw new Error("sendEvent: 'instanceId' is required and cannot be empty.");
    }

    if (!eventName) {
      throw new Error("sendEvent: 'eventName' is required and cannot be empty.");
    }

    const id = this.nextSequenceNumber();
    const encodedData = eventData !== undefined ? JSON.stringify(eventData) : undefined;
    const action = ph.newSendEventAction(id, instanceId, eventName, encodedData);
    this._pendingActions[action.getId()] = action;
  }

  /**
   * Creates a new deterministic UUID that is safe for replay within an orchestration.
   *
   * Uses UUID v5 (name-based with SHA-1) per RFC 4122 §4.3.
   * The generated GUID is deterministic based on instanceId, currentUtcDateTime, and a counter,
   * ensuring the same value is produced during replay.
   */
  newGuid(): string {
    const NAMESPACE_UUID = "9e952958-5e33-4daf-827f-2fa12937b875";

    // Build the name string: instanceId_datetime_counter
    const guidNameValue = `${this._instanceId}_${this._currentUtcDatetime.toISOString()}_${this._newGuidCounter}`;
    this._newGuidCounter++;

    return this.generateDeterministicGuid(NAMESPACE_UUID, guidNameValue);
  }

  /**
   * Generates a deterministic GUID using UUID v5 algorithm.
   * The output format is compatible with other Durable Task SDKs.
   */
  private generateDeterministicGuid(namespace: string, name: string): string {
    // Parse namespace UUID string to bytes (big-endian/network order)
    const namespaceBytes = this.parseUuidToBytes(namespace);

    // Convert name to UTF-8 bytes
    const nameBytes = Buffer.from(name, "utf-8");

    // Compute SHA-1 hash of namespace + name
    const hash = createHash("sha1");
    hash.update(namespaceBytes);
    hash.update(nameBytes);
    const hashBytes = hash.digest();

    // Take first 16 bytes of hash
    const guidBytes = Buffer.alloc(16);
    hashBytes.copy(guidBytes, 0, 0, 16);

    // Set version to 5 (UUID v5)
    guidBytes[6] = (guidBytes[6] & 0x0f) | 0x50;

    // Set variant to RFC 4122
    guidBytes[8] = (guidBytes[8] & 0x3f) | 0x80;

    // Convert to GUID byte order for formatting
    this.swapGuidBytes(guidBytes);

    return this.formatGuidBytes(guidBytes);
  }

  /**
   * Swaps bytes to convert between UUID (big-endian) and GUID (mixed-endian) byte order.
   * GUIDs store the first 3 components (Data1, Data2, Data3) in little-endian format.
   */
  private swapGuidBytes(bytes: Buffer): void {
    [bytes[0], bytes[3]] = [bytes[3], bytes[0]];
    [bytes[1], bytes[2]] = [bytes[2], bytes[1]];
    [bytes[4], bytes[5]] = [bytes[5], bytes[4]];
    [bytes[6], bytes[7]] = [bytes[7], bytes[6]];
  }

  /**
   * Parses a UUID string to a byte buffer in big-endian (network) order.
   */
  private parseUuidToBytes(uuid: string): Buffer {
    const hex = uuid.replace(/-/g, "");
    return Buffer.from(hex, "hex");
  }

  /**
   * Formats a GUID byte buffer as a string in standard GUID format (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).
   */
  private formatGuidBytes(bytes: Buffer): string {
    const data1 = Buffer.from(bytes.subarray(0, 4)).reverse().toString("hex");
    const data2 = Buffer.from(bytes.subarray(4, 6)).reverse().toString("hex");
    const data3 = Buffer.from(bytes.subarray(6, 8)).reverse().toString("hex");
    const data4 = bytes.subarray(8, 10).toString("hex");
    const data5 = bytes.subarray(10, 16).toString("hex");

    return `${data1}-${data2}-${data3}-${data4}-${data5}`;
  }
  /**
   * Creates a retry timer for a retryable task.
   * The timer will be associated with the retryable task so that when it fires,
   * the original task can be rescheduled.
   *
   * @param retryableTask - The retryable task to create a timer for
   * @param delayMs - The delay in milliseconds before the timer fires
   * @returns The timer task
   */
  createRetryTimer(retryableTask: RetryTaskBase<any>, delayMs: number): RetryTimerTask<any> {
    if (delayMs <= 0) {
      throw new Error(`delayMs must be a positive number, but received ${delayMs}`);
    }

    const timerId = this.nextSequenceNumber();
    const fireAt = new Date(this._currentUtcDatetime.getTime() + delayMs);
    // Create a RetryTimerTask that holds a reference to the retryable task
    const retryTimerTask = new RetryTimerTask(retryableTask);
    this.scheduleTimer(retryTimerTask, fireAt.getTime(), this._currentUtcDatetime.getTime(), timerId);

    return retryTimerTask;
  }

  /**
   * Creates the appropriate retry task or a plain CompletableTask based on the options.
   *
   * @param action - The orchestrator action
   * @param id - The sequence ID for task tracking
   * @param options - The task options (may contain retry configuration)
   * @param taskType - Whether this is an activity or sub-orchestration
   * @returns The created task
   */
  private createRetryTaskOrDefault<TOutput>(
    action: pb.OrchestratorAction,
    id: number,
    options: TaskOptions | SubOrchestrationOptions | undefined,
    taskType: RetryTaskType
  ): CompletableTask<TOutput> {
    if (options?.retry && isRetryPolicy(options.retry)) {
      const retryableTask = new RetryableTask<TOutput>(
        options.retry,
        action,
        this._currentUtcDatetime,
        taskType,
      );
      this._pendingTasks[id] = retryableTask;
      return retryableTask;
    }

    if (options?.retry && isRetryHandler(options.retry)) {
      // Normalize to AsyncRetryHandler — wraps sync handlers via Promise.resolve,
      // and is a no-op for handlers that already return a Promise.
      const handler = toAsyncRetryHandler(options.retry);
      const retryHandlerTask = new RetryHandlerTask<TOutput>(
        handler,
        this,
        action,
        this._currentUtcDatetime,
        taskType,
      );
      this._pendingTasks[id] = retryHandlerTask;
      return retryHandlerTask;
    }

    const task = new CompletableTask<TOutput>();
    this._pendingTasks[id] = task;
    return task;
  }

  /**
   * Reschedules a retry task for retry by creating a new action with a new ID.
   * This is called when a retry timer fires or a retry handler returns true.
   *
   * @param retryTask - The retry task to reschedule (RetryableTask or RetryHandlerTask)
   */
  rescheduleRetryTask(retryTask: RetryTaskBase<any>): void {
    const originalAction = retryTask.action;
    const newId = this.nextSequenceNumber();

    let newAction: pb.OrchestratorAction;

    if (retryTask.taskType === "activity") {
      // Reschedule an activity task
      const scheduleTask = originalAction.getScheduletask();
      if (!scheduleTask) {
        throw new Error("Expected ScheduleTaskAction on activity retry task");
      }
      const name = scheduleTask.getName();
      const input = scheduleTask.getInput()?.getValue();
      const tags = mapToRecord(scheduleTask.getTagsMap());
      const version = scheduleTask.getVersion()?.getValue();
      newAction = ph.newScheduleTaskAction(newId, name, input, tags, version);
    } else {
      // Reschedule a sub-orchestration task
      const subOrch = originalAction.getCreatesuborchestration();
      if (!subOrch) {
        throw new Error("Expected CreateSubOrchestrationAction on sub-orchestration retry task");
      }
      const name = subOrch.getName();
      const instanceId = subOrch.getInstanceid();
      const input = subOrch.getInput()?.getValue();
      const tags = mapToRecord(subOrch.getTagsMap());
      const version = subOrch.getVersion()?.getValue();
      newAction = ph.newCreateSubOrchestrationAction(newId, name, instanceId, input, tags, version);
    }

    // Register the new action
    this._pendingActions[newAction.getId()] = newAction;

    // Update the task's action reference so it stays in sync with the new ID
    retryTask.updateAction(newAction);

    // Map the retry task to the new action ID
    this._pendingTasks[newId] = retryTask;
  }
}

/**
 * Implementation of OrchestrationEntityFeature for interacting with entities from orchestrations.
 *
 * @remarks
 * This class provides the entity feature for the RuntimeOrchestrationContext.
 * It allows orchestrations to call entities (request/response), signal entities (one-way),
 * and acquire locks on entities for critical sections.
 */
class RuntimeOrchestrationEntityFeature implements OrchestrationEntityFeature {
  private readonly context: RuntimeOrchestrationContext;
  /**
   * Tracks pending entity calls by requestId.
   * Used to correlate responses (EntityOperationCompleted/Failed) with the original call.
   */
  readonly pendingEntityCalls: Map<
    string,
    { task: CompletableTask<any>; entityId: EntityInstanceId; operationName: string }
  >;

  /**
   * Tracks pending lock acquisitions by criticalSectionId.
   * Used to correlate EntityLockGranted events with the original lock request.
   */
  readonly pendingLockRequests: Map<
    string,
    { task: CompletableTask<LockHandle>; lockSet: EntityInstanceId[] }
  >;

  /**
   * Current critical section state. Null if not in a critical section.
   */
  private criticalSection: {
    id: string;
    lockedEntities: EntityInstanceId[];
    availableEntities: Set<string>; // Entity IDs available for calls (not currently in a call)
  } | null = null;

  /**
   * Whether a lock acquisition is pending (lock request sent but not yet granted).
   * This is used to prevent calling entities before the lock is granted.
   */
  private lockAcquisitionPending = false;

  constructor(context: RuntimeOrchestrationContext) {
    this.context = context;
    this.pendingEntityCalls = new Map();
    this.pendingLockRequests = new Map();
    this.criticalSection = null;
    this.lockAcquisitionPending = false;
  }

  /**
   * Whether this orchestration is currently inside a critical section.
   */
  get isInsideCriticalSection(): boolean {
    return this.criticalSection !== null;
  }

  /**
   * The ID of the current critical section, or undefined if not in a critical section.
   */
  get currentCriticalSectionId(): string | undefined {
    return this.criticalSection?.id;
  }

  /**
   * Calls an operation on an entity and waits for it to complete.
   *
   * @param id - The target entity instance ID.
   * @param operationName - The name of the operation to invoke.
   * @param input - Optional input to pass to the operation.
   * @param options - Optional call options.
   * @returns A task that completes when the entity operation finishes.
   *
   * @remarks
   * This creates a SendEntityMessageAction with an EntityOperationCalledEvent.
   * The orchestration waits for EntityOperationCompletedEvent or EntityOperationFailedEvent.
   */
  callEntity<TResult = void>(
    id: EntityInstanceId,
    operationName: string,
    input?: unknown,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    options?: CallEntityOptions,
  ): Task<TResult> {
    // Validate the transition if in a critical section
    if (this.criticalSection) {
      // Check if lock acquisition is still pending
      if (this.lockAcquisitionPending) {
        throw new Error(
          "Must await the completion of the lock request prior to calling any entity.",
        );
      }

      const entityIdStr = id.toString();
      if (!this.criticalSection.availableEntities.has(entityIdStr)) {
        // Check if this entity is even in the lock set
        const isLocked = this.criticalSection.lockedEntities.some(
          (e) => e.toString() === entityIdStr,
        );
        if (isLocked) {
          throw new Error(
            "Must not call an entity from a critical section while a prior call to the same entity is still pending.",
          );
        } else {
          throw new Error(
            "Must not call an entity from a critical section if it is not one of the locked entities.",
          );
        }
      }
      // Mark entity as unavailable until call completes
      this.criticalSection.availableEntities.delete(entityIdStr);
    }

    const actionId = this.context.nextSequenceNumber();
    const requestId = this.context.newGuid();
    const encodedInput = input !== undefined ? JSON.stringify(input) : undefined;
    const instanceIdString = id.toString();
    const parentInstanceId = this.context.instanceId;
    const parentExecutionId = this.context._executionId;

    const action = ph.newSendEntityMessageCallAction(
      actionId,
      instanceIdString,
      operationName,
      requestId,
      parentInstanceId,
      parentExecutionId,
      encodedInput,
    );

    this.context._pendingActions[action.getId()] = action;

    // Create a completable task that will be completed when the response arrives
    const task = new CompletableTask<TResult>();

    // Track this pending call so we can correlate the response by requestId
    this.pendingEntityCalls.set(requestId, { task, entityId: id, operationName });

    return task;
  }

  /**
   * Called after an entity call within a critical section completes.
   * Makes the entity available for calls again.
   */
  recoverLockAfterCall(entityId: EntityInstanceId): void {
    if (this.criticalSection) {
      this.criticalSection.availableEntities.add(entityId.toString());
    }
  }

  /**
   * Signals an operation on an entity without waiting for a response.
   *
   * @param id - The target entity instance ID.
   * @param operationName - The name of the operation to invoke.
   * @param input - Optional input to pass to the operation.
   * @param options - Optional signal options (e.g., scheduled time).
   *
   * @remarks
   * This creates a SendEntityMessageAction with an EntityOperationSignaledEvent.
   * The orchestration does not wait for the entity to process the operation.
   */
  signalEntity(
    id: EntityInstanceId,
    operationName: string,
    input?: unknown,
    options?: SignalEntityOptions,
  ): void {
    // Validate: cannot signal a locked entity from within a critical section
    if (this.criticalSection) {
      const entityIdStr = id.toString();
      const isLocked = this.criticalSection.lockedEntities.some(
        (e) => e.toString() === entityIdStr,
      );
      if (isLocked) {
        throw new Error("Must not signal a locked entity from a critical section.");
      }
    }

    const actionId = this.context.nextSequenceNumber();
    const requestId = this.context.newGuid();
    const encodedInput = input !== undefined ? JSON.stringify(input) : undefined;
    const instanceIdString = id.toString();

    const action = ph.newSendEntityMessageSignalAction(
      actionId,
      instanceIdString,
      operationName,
      requestId,
      encodedInput,
      options?.signalTime,
    );

    this.context._pendingActions[action.getId()] = action;
  }

  /**
   * Acquires locks on one or more entities for a critical section.
   *
   * @param entityIds - The entities to lock.
   * @returns A task that completes when all locks are acquired, with a handle to release the locks.
   *
   * @remarks
   * Entities are sorted before lock acquisition to prevent deadlocks.
   * Duplicates are removed automatically.
   */
  lockEntities(...entityIds: EntityInstanceId[]): Task<LockHandle> {
    if (entityIds.length === 0) {
      throw new Error("The list of entities to lock must not be empty.");
    }

    if (this.criticalSection) {
      throw new Error("Must not enter another critical section from within a critical section.");
    }

    // Sort entities for deterministic ordering (prevents deadlocks).
    // Use ordinal (UTF-16 code unit) comparison for cross-platform consistency,
    // matching .NET's StringComparer.Ordinal. localeCompare() is locale-dependent
    // and can produce different orderings on different machines/locales.
    const sortedEntities = [...entityIds].sort((a, b) => {
      const aStr = a.toString();
      const bStr = b.toString();
      return aStr < bStr ? -1 : aStr > bStr ? 1 : 0;
    });

    // Remove duplicates
    const uniqueEntities: EntityInstanceId[] = [];
    for (const entity of sortedEntities) {
      const entityStr = entity.toString();
      if (
        uniqueEntities.length === 0 ||
        uniqueEntities[uniqueEntities.length - 1].toString() !== entityStr
      ) {
        uniqueEntities.push(entity);
      }
    }

    const actionId = this.context.nextSequenceNumber();
    const criticalSectionId = this.context.newGuid();
    const lockSet = uniqueEntities.map((e) => e.toString());
    const parentInstanceId = this.context.instanceId;

    const action = ph.newSendEntityMessageLockAction(
      actionId,
      criticalSectionId,
      lockSet,
      parentInstanceId,
    );

    this.context._pendingActions[action.getId()] = action;

    // Initialize critical section state (availableEntities is empty until lock is granted)
    this.criticalSection = {
      id: criticalSectionId,
      lockedEntities: uniqueEntities,
      availableEntities: new Set<string>(), // Empty until lock is granted
    };

    // Mark that we're waiting for the lock to be granted
    this.lockAcquisitionPending = true;

    // Create a completable task that will be completed when the lock is granted
    const task = new CompletableTask<LockHandle>();

    // Track this pending lock request
    this.pendingLockRequests.set(criticalSectionId, { task, lockSet: uniqueEntities });

    return task;
  }

  /**
   * Called when EntityLockGrantedEvent is received.
   * Completes the pending lock request and returns the lock handle.
   */
  completeLockAcquisition(criticalSectionId: string): void {
    const pendingRequest = this.pendingLockRequests.get(criticalSectionId);
    if (pendingRequest) {
      this.pendingLockRequests.delete(criticalSectionId);

      // Now that lock is granted, populate availableEntities and clear pending flag
      if (this.criticalSection) {
        this.criticalSection.availableEntities = new Set(
          pendingRequest.lockSet.map((e) => e.toString()),
        );
      }
      this.lockAcquisitionPending = false;

      // Create the lock releaser
      const lockHandle = new EntityLockReleaser(this.context, this, criticalSectionId);
      pendingRequest.task.complete(lockHandle);
    }
  }

  /**
   * Checks whether the orchestration is currently inside a critical section.
   *
   * @returns Information about the current critical section state.
   */
  isInCriticalSection(): CriticalSectionInfo {
    if (this.criticalSection) {
      return {
        inSection: true,
        lockedEntities: [...this.criticalSection.lockedEntities],
      };
    } else {
      return {
        inSection: false,
      };
    }
  }

  /**
   * Exits the critical section, releasing all locks.
   *
   * @param criticalSectionId - Optional: only exit if the ID matches.
   */
  exitCriticalSection(criticalSectionId?: string): void {
    if (!this.criticalSection) {
      return;
    }

    if (criticalSectionId && criticalSectionId !== this.criticalSection.id) {
      return;
    }

    // Send unlock messages to all locked entities
    for (const entity of this.criticalSection.lockedEntities) {
      const actionId = this.context.nextSequenceNumber();
      const action = ph.newSendEntityMessageUnlockAction(
        actionId,
        this.criticalSection.id,
        entity.toString(),
        this.context.instanceId,
      );
      this.context._pendingActions[action.getId()] = action;
    }

    // Clear critical section state
    this.criticalSection = null;
  }
}

/**
 * Lock releaser that exits the critical section when released.
 */
class EntityLockReleaser implements LockHandle {
  private readonly context: RuntimeOrchestrationContext;
  private readonly entityFeature: RuntimeOrchestrationEntityFeature;
  private readonly criticalSectionId: string;
  private released = false;

  constructor(
    context: RuntimeOrchestrationContext,
    entityFeature: RuntimeOrchestrationEntityFeature,
    criticalSectionId: string,
  ) {
    this.context = context;
    this.entityFeature = entityFeature;
    this.criticalSectionId = criticalSectionId;
  }

  /**
   * Releases all entity locks held by this lock handle.
   */
  release(): void {
    if (this.released) {
      return; // Already released
    }

    this.released = true;
    this.entityFeature.exitCriticalSection(this.criticalSectionId);
  }
}