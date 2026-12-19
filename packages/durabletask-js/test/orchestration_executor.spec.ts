// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { CompleteOrchestrationAction, OrchestratorAction } from "../src/proto/orchestrator_service_pb";
import { OrchestrationContext } from "../src/task/context/orchestration-context";
import {
  newEventRaisedEvent,
  newEventSentEvent,
  newExecutionStartedEvent,
  newOrchestratorStartedEvent,
  newResumeEvent,
  newSubOrchestrationCompletedEvent,
  newSubOrchestrationCreatedEvent,
  newSubOrchestrationFailedEvent,
  newSuspendEvent,
  newTaskCompletedEvent,
  newTaskFailedEvent,
  newTaskScheduledEvent,
  newTerminatedEvent,
  newTimerCreatedEvent,
  newTimerFiredEvent,
} from "../src/utils/pb-helper.util";
import { OrchestrationExecutor, OrchestrationExecutionResult } from "../src/worker/orchestration-executor";
import * as pb from "../src/proto/orchestrator_service_pb";
import { Registry } from "../src/worker/registry";
import { TOrchestrator } from "../src/types/orchestrator.type";
import { NoOpLogger, StructuredLogger, LogEvent } from "../src/types/logger.type";
import { EVENT_ORCHESTRATION_UNEXPECTED_EVENT } from "../src/worker/logs";
import { ActivityContext } from "../src/task/context/activity-context";
import { CompletableTask } from "../src/task/completable-task";
import { TaskCancelledError } from "../src/task/exception/task-cancelled-error";
import { Task } from "../src/task/task";
import { getName, whenAll, whenAny } from "../src/task";
import { RuntimeOrchestrationContext } from "../src/worker/runtime-orchestration-context";
import { EntityInstanceId } from "../src/entities/entity-instance-id";
import { EntityOperationFailedException } from "../src/entities/entity-operation-failed-exception";

// Use NoOpLogger to suppress log output during tests
const testLogger = new NoOpLogger();

const TEST_INSTANCE_ID = "abc123";

describe("Orchestration Context", () => {
  it("exposes getter-only source lineage with an undefined manual default", () => {
    const ctx = new RuntimeOrchestrationContext(TEST_INSTANCE_ID);
    expect(ctx.sourceInstanceId).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(RuntimeOrchestrationContext.prototype, "sourceInstanceId")).toMatchObject({
      get: expect.any(Function),
      set: undefined,
    });
    expect(Reflect.set(ctx, "sourceInstanceId", "changed")).toBe(false);
  });

  it("keeps manual construction compatible with an empty, getter-only name", () => {
    const ctx = new RuntimeOrchestrationContext(TEST_INSTANCE_ID);
    expect(ctx).toMatchObject({ instanceId: TEST_INSTANCE_ID, name: "", version: "" });
    expect(Object.getOwnPropertyDescriptor(RuntimeOrchestrationContext.prototype, "name")).toMatchObject({
      get: expect.any(Function),
      set: undefined,
    });
    expect(Reflect.set(ctx, "name", "changed")).toBe(false);
  });
});

describe("Orchestration Executor", () => {
  it.each([undefined, "", "Source:@Case/with.punctuation-123"])(
    "preserves source %s independently of parent, identity, version, actions, and replay",
    async (sourceInstanceId) => {
      const parent = { name: "Parent", instanceId: "parent-id", taskScheduledId: 42 };
      const observed = jest.fn();
      const registry = new Registry();
      registry.addNamedOrchestrator("Flow", async function* (ctx, input) {
        observed(ctx.sourceInstanceId, ctx.parent, ctx.instanceId, ctx.version, ctx.isReplaying, input);
        yield ctx.callActivity("Work");
        observed(ctx.sourceInstanceId, ctx.parent, ctx.instanceId, ctx.version, ctx.isReplaying, input);
        ctx.continueAsNew(input, true);
      });
      for (const parentMetadata of [undefined, parent]) {
        observed.mockClear();
        const startEvents = [
          newOrchestratorStartedEvent(),
          newExecutionStartedEvent("Flow", TEST_INSTANCE_ID, '"input"', parentMetadata, undefined, "1.0"),
        ];
        const initial = await new OrchestrationExecutor(registry, testLogger).execute(
          TEST_INSTANCE_ID, [], startEvents, "execution-id", sourceInstanceId,
        );
        expect(observed).toHaveBeenCalledWith(sourceInstanceId, parentMetadata, TEST_INSTANCE_ID, "1.0", false, "input");
        expect(initial.actions).toHaveLength(1);
        expect(initial.actions[0].getId()).toBe(1);
        expect(initial.actions[0].getScheduletask()?.getName()).toBe("Work");

        observed.mockClear();
        const replay = await new OrchestrationExecutor(registry, testLogger).execute(
          TEST_INSTANCE_ID,
          [...startEvents, newTaskScheduledEvent(1, "Work")],
          [newTaskCompletedEvent(1, '"done"')],
          "execution-id",
          sourceInstanceId,
        );
        expect(observed.mock.calls).toEqual([
          [sourceInstanceId, parentMetadata, TEST_INSTANCE_ID, "1.0", true, "input"],
          [sourceInstanceId, parentMetadata, TEST_INSTANCE_ID, "1.0", false, "input"],
        ]);
        const completed = getAndValidateSingleCompleteOrchestrationAction(replay);
        expect(completed?.getOrchestrationstatus()).toBe(pb.OrchestrationStatus.ORCHESTRATION_STATUS_CONTINUED_AS_NEW);
        expect(completed?.getResult()?.getValue()).toBe('"input"');
      }
    },
  );

  it.each([undefined, "1.0.0"])(
    "preserves each logical name on initial execution and replay with registration version %s",
    async (registrationVersion) => {
      async function* implementation(ctx: OrchestrationContext) {
        const initialName = ctx.name;
        ctx.setCustomStatus([initialName, ctx.isReplaying]);
        yield ctx.callActivity("Work");
        return [initialName, ctx.name, ctx.instanceId, ctx.version, ctx.isReplaying];
      }
      const registry = new Registry();
      const names = ["LogicalFlow", "logicalFlow"];
      for (const name of names) {
        registry.addNamedOrchestrator(name, implementation, registrationVersion);
      }

      for (const name of names) {
        const startEvents = [
          newOrchestratorStartedEvent(),
          newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined, undefined, undefined, "1.0.0"),
        ];
        const initial = await new OrchestrationExecutor(registry, testLogger, undefined, "worker-default").execute(
          TEST_INSTANCE_ID,
          [],
          startEvents,
        );
        expect(initial.customStatus).toBe(JSON.stringify([name, false]));
        expect(initial.actions).toHaveLength(1);
        expect(initial.actions[0].getScheduletask()?.getName()).toBe("Work");

        const replay = await new OrchestrationExecutor(registry, testLogger, undefined, "worker-default").execute(
          TEST_INSTANCE_ID,
          [...startEvents, newTaskScheduledEvent(1, "Work")],
          [newTaskCompletedEvent(1, '"done"')],
        );
        expect(replay.customStatus).toBe(JSON.stringify([name, true]));
        const completed = getAndValidateSingleCompleteOrchestrationAction(replay);
        expect(completed?.getOrchestrationstatus()).toBe(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
        expect(completed?.getResult()?.getValue()).toBe(JSON.stringify([name, name, TEST_INSTANCE_ID, "1.0.0", false]));
      }
    },
  );

  it("should validate the orchestrator function input population", async () => {
    const orchestrator: TOrchestrator = async (ctx: OrchestrationContext, input: any) => {
      // return all orchestrator inputs back as the output
      return [input, ctx.instanceId, ctx.currentUtcDateTime, ctx.isReplaying];
    };

    const testInput = 42;
    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    const startTime = new Date();
    const newEvents = [
      newOrchestratorStartedEvent(startTime),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, JSON.stringify(testInput)),
    ];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, [], newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()).not.toBeNull();
    const expectedOutput = [testInput, TEST_INSTANCE_ID, startTime.toISOString(), false];
    expect(completeAction?.getResult()?.getValue()).toEqual(JSON.stringify(expectedOutput));
  });

  it("should test the actions output for a completed orchestration", async () => {
    const emptyOrchestrator: TOrchestrator = async (_: OrchestrationContext) => {
      return "done";
    };
    const registry = new Registry();
    const name = registry.addOrchestrator(emptyOrchestrator);
    const newEvents = [newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined)];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, [], newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()).not.toBeNull();
    expect(completeAction?.getResult()?.getValue()).toEqual('"done"');
  });
  it("should test the effect of scheduling an unregistered orchestrator", async () => {
    const registry = new Registry();
    const name = "Bogus";
    const newEvents = [newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined)];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, [], newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    expect(completeAction?.getFailuredetails()?.getErrortype()).toEqual("OrchestratorNotRegisteredError");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).not.toBeNull();
  });
  it("should the actions output for the createTimer orchestrator method", async () => {
    const delayOrchestrator: TOrchestrator = async function* (ctx: OrchestrationContext) {
      const dueTime = new Date(ctx.currentUtcDateTime.getTime() + 1000);
      yield ctx.createTimer(dueTime);
      return "done";
    };
    const registry = new Registry();
    const name = registry.addOrchestrator(delayOrchestrator);
    // Set start time to 2020-01-01 12:00:00
    const startTime = new Date(2020, 0, 1, 12, 0, 0);
    const expectedFireAt = new Date(startTime.getTime() + 1000);
    const newEvents = [
      newOrchestratorStartedEvent(startTime),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
    ];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, [], newEvents);
    expect(result.actions).not.toBeNull();
    expect(result.actions.length).toEqual(1);
    expect(result.actions[0]?.constructor?.name).toEqual(OrchestratorAction.name);
    expect(result.actions[0]?.getId()).toEqual(1);
    expect(result.actions[0]?.getCreatetimer()?.getFireat()?.toDate()).toEqual(expectedFireAt);
  });
  it("should test the resumption of a task using a timerFired event", async () => {
    const delayOrchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const dueTime = new Date(ctx.currentUtcDateTime.getTime() + 1000);
      yield ctx.createTimer(dueTime);
      return "done";
    };
    const registry = new Registry();
    const name = registry.addOrchestrator(delayOrchestrator);
    // Set start time to 2020-01-01 12:00:00
    const startTime = new Date(2020, 0, 1, 12, 0, 0);
    const expectedFireAt = new Date(startTime.getTime() + 1000);
    const oldEvents = [
      newOrchestratorStartedEvent(startTime),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
      newTimerCreatedEvent(1, expectedFireAt),
    ];
    const newEvents = [newTimerFiredEvent(1, expectedFireAt)];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()).not.toBeNull();
    expect(completeAction?.getResult()?.getValue()).toEqual('"done"');
  });
  it("should test the actions output for the callActivity orchestrator method", async () => {
    const dummyActivity = async (_: ActivityContext) => {
      // do nothing
    };
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any) {
      yield ctx.callActivity(dummyActivity);
      return "done";
    };
    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    const newEvents = [newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined)];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, [], newEvents);
    expect(result.actions).not.toBeNull();
    expect(result.actions.length).toEqual(1);
    expect(result.actions[0]?.constructor?.name).toEqual(OrchestratorAction.name);
    expect(result.actions[0]?.getId()).toEqual(1);
    expect(result.actions[0]?.getScheduletask()?.getName()).toEqual("dummyActivity");
  });

  it("should include tags on scheduled activity actions", async () => {
    const dummyActivity = async (_: ActivityContext) => {
      // do nothing
    };
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any) {
      yield ctx.callActivity(dummyActivity, undefined, { tags: { env: "test", owner: "durable" } });
      return "done";
    };
    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    const newEvents = [newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined)];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, [], newEvents);
    const scheduleTask = result.actions[0]?.getScheduletask();

    expect(result.actions.length).toEqual(1);
    expect(result.actions[0]?.hasScheduletask()).toBeTruthy();
    expect(scheduleTask?.getTagsMap().get("env")).toEqual("test");
    expect(scheduleTask?.getTagsMap().get("owner")).toEqual("durable");
  });
  it("should test the successful completion of an activity task", async () => {
    const dummyActivity = async (_: ActivityContext) => {
      // do nothing
    };
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const result = yield ctx.callActivity(dummyActivity);
      return result;
    };
    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
      newTaskScheduledEvent(1, dummyActivity.name),
    ];
    const encodedOutput = JSON.stringify("done!");
    const newEvents = [newTaskCompletedEvent(1, encodedOutput)];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual(encodedOutput);
  });
  it("should test the successful completion of an activity task (additional case)", async () => {
    const dummyActivity = async (_: ActivityContext) => {
      // do nothing
    };
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const result = yield ctx.callActivity(dummyActivity);
      return result;
    };
    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
      newTaskScheduledEvent(1, dummyActivity.name),
    ];
    const encodedOutput = JSON.stringify("done!");
    const newEvents = [newTaskCompletedEvent(1, encodedOutput)];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);

    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual(encodedOutput);
  });
  it("should test the failure of an activity task", async () => {
    const dummyActivity = async (_: ActivityContext) => {
      // do nothing
    };
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, orchestratorInput: any): any {
      const result = yield ctx.callActivity(dummyActivity, orchestratorInput);
      return result;
    };
    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
      newTaskScheduledEvent(1, getName(dummyActivity)),
    ];
    const ex = new Error("Kah-BOOOOM!!!");
    const newEvents = [newTaskFailedEvent(1, ex)];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    expect(completeAction?.getFailuredetails()?.getErrortype()).toEqual("TaskFailedError");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain(ex.message);
    // TODO: In javascript this becomes an Anonymous function call (e.g., Object.<anonymous>)
    // can we do traceback in it?
    // Make sure the line of code where the exception was raised is included in the stack trace
    // const userCodeStatement = "ctx.callActivity(dummyActivity, orchestratorInput)";
    // expect(completeAction?.getFailuredetails()?.getStacktrace()?.getValue()).toContain(userCodeStatement);
  });
  it("should handle a task completion event with an unmatched taskScheduledId without error", async () => {
    const dummyActivity = async (_: ActivityContext) => {
      // do nothing
    };
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const result = yield ctx.callActivity(dummyActivity);
      return result;
    };
    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
      newTaskScheduledEvent(1, dummyActivity.name),
    ];
    // Send a completion event with a non-matching taskScheduledId (999)
    const newEvents = [newTaskCompletedEvent(999, JSON.stringify("result"))];
    const executor = new OrchestrationExecutor(registry, testLogger);

    // Should not throw — the unmatched event is logged and the orchestration continues waiting
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    // Orchestration should still be waiting (task at id 1 was not completed)
    expect(result.actions.length).toEqual(0);
  });

  it("should handle a task completion event with taskScheduledId 0 by looking up the task (not skipping due to falsy 0)", async () => {
    // This test validates the fix for issue #148: the old code used `if (taskId)` which
    // treated taskId === 0 as falsy and skipped the lookup entirely. The fix uses
    // `if (taskId !== undefined)` so that 0 is properly looked up.
    const dummyActivity = async (_: ActivityContext) => {
      // do nothing
    };
    const injectedTask = new CompletableTask<string>();

    // Use an orchestrator that injects a CompletableTask at _pendingTasks[0]
    // to simulate a task with taskScheduledId = 0
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const runtimeCtx = ctx as unknown as RuntimeOrchestrationContext;
      runtimeCtx._pendingTasks[0] = injectedTask;
      const result = yield ctx.callActivity(dummyActivity);
      return result;
    };
    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    registry.addActivity(dummyActivity);
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
      newTaskScheduledEvent(1, dummyActivity.name),
    ];
    // Send completion for taskId 0 — with the fix, this completes the injected task
    const newEvents = [newTaskCompletedEvent(0, JSON.stringify("result-for-zero"))];
    const executor = new OrchestrationExecutor(registry, testLogger);

    await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    // With the fix (taskId !== undefined): the lookup at _pendingTasks[0] finds the injected
    // task and completes it. With the old code (if (taskId)): 0 is falsy, the lookup is
    // skipped, and the task is never completed.
    expect(injectedTask.isComplete).toBe(true);
    expect(injectedTask.getResult()).toEqual("result-for-zero");
  });

  it("should handle a sub-orchestration completion event with taskScheduledId 0 by looking up the task", async () => {
    // Same regression test as above but for handleSubOrchestrationCompleted
    const subOrchestrator = async (_: OrchestrationContext) => {
      // do nothing
    };
    const injectedTask = new CompletableTask<string>();

    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const runtimeCtx = ctx as unknown as RuntimeOrchestrationContext;
      // Inject a CompletableTask at ID 0
      runtimeCtx._pendingTasks[0] = injectedTask;
      const res = yield ctx.callSubOrchestrator(subOrchestrator);
      return res;
    };
    const registry = new Registry();
    const subOrchestratorName = registry.addOrchestrator(subOrchestrator);
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID, undefined),
      newSubOrchestrationCreatedEvent(1, subOrchestratorName, "sub-orch-123"),
    ];
    // Send completion for taskId 0
    const newEvents = [newSubOrchestrationCompletedEvent(0, JSON.stringify("sub-result-zero"))];
    const executor = new OrchestrationExecutor(registry, testLogger);

    await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    // With the fix: the lookup at _pendingTasks[0] finds the injected task and completes it.
    // With the old code: 0 is falsy, lookup is skipped, task never completed.
    expect(injectedTask.isComplete).toBe(true);
    expect(injectedTask.getResult()).toEqual("sub-result-zero");
  });

  it("should test the non-determinism detection logic when callTimer is expected but some other method (callActivity) is called instead", async () => {
    const dummyActivity = async (_: ActivityContext) => {
      // do nothing
    };
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const result = yield ctx.callActivity(dummyActivity);
      return result;
    };
    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    const fireAt = new Date();
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
      newTimerCreatedEvent(1, fireAt),
    ];
    const newEvents = [newTimerFiredEvent(1, fireAt)];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    expect(completeAction?.getFailuredetails()?.getErrortype()).toEqual("NonDeterminismError");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("1");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("createTimer");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("callActivity");
  });
  it("should test the non-determinism detection logic when invoking activity functions", async () => {
    const orchestrator: TOrchestrator = async function* (_: OrchestrationContext): any {
      const result = yield new CompletableTask(); // dummy task
      return result;
    };
    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
      newTaskScheduledEvent(1, "bogusActivity"),
    ];
    const newEvents = [newTaskCompletedEvent(1, "done!")];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    expect(completeAction?.getFailuredetails()?.getErrortype()).toEqual("NonDeterminismError");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("1");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("callActivity");
  });
  it("should test the non-determinism detection when an activity exists in the history but a non-activity is in the code", async () => {
    const dummyActivity = async (_: ActivityContext) => {
      // do nothing
    };
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      // Create a timer when the history expects an activity call
      yield ctx.createTimer(new Date());
    };
    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
      newTaskScheduledEvent(1, getName(dummyActivity)),
    ];
    const newEvents = [newTaskCompletedEvent(1)];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    expect(completeAction?.getFailuredetails()?.getErrortype()).toEqual("NonDeterminismError");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("1");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("callActivity");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("createTimer");
  });
  it("should test the non-determinism detection when calling an activity with a name that differs from the name in the history", async () => {
    const dummyActivity = async (_: ActivityContext) => {
      // do nothing
    };
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      // Create a timer when the history expects an activity call
      yield ctx.callActivity(dummyActivity);
    };
    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
      newTaskScheduledEvent(1, "originalActivity"),
    ];
    const newEvents = [newTaskCompletedEvent(1)];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    expect(completeAction?.getFailuredetails()?.getErrortype()).toEqual("NonDeterminismError");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("1");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("callActivity");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("originalActivity");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("dummyActivity");
  });
  it("should test that a sub-orchestration task is completed when the sub-orchestration completes", async () => {
    const subOrchestrator = async (_: OrchestrationContext) => {
      // do nothing
    };
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const res = yield ctx.callSubOrchestrator(subOrchestrator);
      return res;
    };
    const registry = new Registry();
    const subOrchestratorName = registry.addOrchestrator(subOrchestrator);
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID, undefined),
      newSubOrchestrationCreatedEvent(1, subOrchestratorName, "sub-orch-123"),
    ];
    const newEvents = [newSubOrchestrationCompletedEvent(1, "42")];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual("42");
  });

  it("should include tags on scheduled sub-orchestration actions", async () => {
    const subOrchestrator = async (_: OrchestrationContext) => {
      // do nothing
    };
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      yield ctx.callSubOrchestrator(subOrchestrator, undefined, { tags: { env: "test" } });
      return "done";
    };
    const registry = new Registry();
    const subOrchestratorName = registry.addOrchestrator(subOrchestrator);
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const newEvents = [newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID, undefined)];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, [], newEvents);
    const createSubOrch = result.actions[0]?.getCreatesuborchestration();

    expect(createSubOrch?.getName()).toEqual(subOrchestratorName);
    expect(createSubOrch?.getTagsMap().get("env")).toEqual("test");
  });
  it("should test that a sub-orchestration task is completed when the sub-orchestration fails", async () => {
    const subOrchestrator = async (_: OrchestrationContext) => {
      // do nothing
    };
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const res = yield ctx.callSubOrchestrator(subOrchestrator);
      return res;
    };
    const registry = new Registry();
    const subOrchestratorName = registry.addOrchestrator(subOrchestrator);
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID, undefined),
      newSubOrchestrationCreatedEvent(1, subOrchestratorName, "sub-orch-123"),
    ];
    const ex = new Error("Kah-BOOOOM!!!");
    const newEvents = [newSubOrchestrationFailedEvent(1, ex)];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    expect(completeAction?.getFailuredetails()?.getErrortype()).toEqual("TaskFailedError");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain(ex.message);
    // TODO
    // // Make sure the line of code where the exception was raised is included in the stack trace
    // user_code_statement = "ctx.call_sub_orchestrator(suborchestrator)"
    // assert user_code_statement in complete_action.failureDetails.stackTrace.value
  });
  it("should test the non-determinism detection when a sub-orchestration action is encountered when it shouldn't be-subOrchestrator", async () => {
    const orchestrator: TOrchestrator = async (_: OrchestrationContext) => {
      const res = new CompletableTask(); // dummy task
      return res;
    };
    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID, undefined),
      newSubOrchestrationCreatedEvent(1, "some_sub_orchestration", "sub-orch-123"),
    ];
    const newEvents = [newSubOrchestrationCompletedEvent(1, "42")];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    expect(completeAction?.getFailuredetails()?.getErrortype()).toEqual("NonDeterminismError");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("1");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("callSubOrchestrator");
    // TODO
    // // Make sure the line of code where the exception was raised is included in the stack trace
    // user_code_statement = "ctx.call_sub_orchestrator(suborchestrator)"
    // assert user_code_statement in complete_action.failureDetails.stackTrace.value
  });
  /**
   * It should test the non-determinism detection when a sub-orchestration action is encounteed when it shouldn't be.
   * This variation tests the case where the expected task type is wrong (e.g. the code schedules a timer task
   * but the history contains a sub-orchestration completed task)
   */
  it("should test the non-determinism detection when a sub-orchestration action is encountered when it shouldn't be-timer", async () => {
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const res = yield ctx.createTimer(new Date()); // Created timer but history expects sub-orchestration
      return res;
    };
    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID, undefined),
      newSubOrchestrationCreatedEvent(1, "some_sub_orchestration", "sub-orch-123"),
    ];
    const newEvents = [newSubOrchestrationCompletedEvent(1, "42")];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    expect(completeAction?.getFailuredetails()?.getErrortype()).toEqual("NonDeterminismError");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("1");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("callSubOrchestrator");
    // TODO
    // // Make sure the line of code where the exception was raised is included in the stack trace
    // user_code_statement = "ctx.call_sub_orchestrator(suborchestrator)"
    // assert user_code_statement in complete_action.failureDetails.stackTrace.value
  });

  it("should produce no actions and log a warning when sub-orchestration completion has unmatched taskId", async () => {
    const subOrchestrator = async (_: OrchestrationContext) => {
      // do nothing
    };
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const res = yield ctx.callSubOrchestrator(subOrchestrator);
      return res;
    };
    const registry = new Registry();
    const subOrchestratorName = registry.addOrchestrator(subOrchestrator);
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID, undefined),
      newSubOrchestrationCreatedEvent(1, subOrchestratorName, "sub-orch-123"),
    ];
    // Send a completion event with a taskId (999) that does not match any pending task.
    const newEvents = [newSubOrchestrationCompletedEvent(999, JSON.stringify("unexpected"))];

    // Use a spy logger to verify the warning log is emitted via handleCompletedTask's guard clause
    const loggedEvents: LogEvent[] = [];
    const spyLogger: StructuredLogger = {
      error: () => {},
      warn: () => {},
      info: () => {},
      debug: () => {},
      logEvent: (_level, event, _message) => {
        loggedEvents.push(event);
      },
    };

    const executor = new OrchestrationExecutor(registry, spyLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    // The orchestration should still be waiting for the real sub-orchestration to complete.
    expect(result.actions.length).toEqual(0);

    // Verify the unexpected event warning was logged (proves the guard clause was hit)
    const unexpectedEvents = loggedEvents.filter(
      (e) => e.eventId === EVENT_ORCHESTRATION_UNEXPECTED_EVENT,
    );
    expect(unexpectedEvents.length).toEqual(1);
    expect(unexpectedEvents[0].properties?.eventType).toEqual("subOrchestrationInstanceCompleted");
    expect(unexpectedEvents[0].properties?.eventId).toEqual(999);
  });

  it("should test that an orchestration can wait for and process an external event sent by a client", async () => {
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const res = yield ctx.waitForExternalEvent("my_event");
      return res;
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);

    let oldEvents: any[] = [];
    let newEvents = [newOrchestratorStartedEvent(), newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)];

    // Execute the orchestration until it is waiting for an external event.
    // The result should be an empty list of actions because the orchestration didn't schedule any work
    let executor = new OrchestrationExecutor(registry, testLogger);
    let result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    expect(result.actions.length).toBe(0);

    // Now send an external event to the orchestration and execute it again.
    // This time the orcehstration should complete
    oldEvents = newEvents;
    newEvents = [newEventRaisedEvent("my_event", "42")];
    executor = new OrchestrationExecutor(registry, testLogger);
    result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual("42");
  });

  it.each([
    { mode: "cancel", duringReminder: false },
    { mode: "cancel", duringReminder: true },
    { mode: "reuse", duringReminder: true },
    { mode: "replace without cancel", duringReminder: false },
  ])(
    "delivers the first approval after a timeout ($mode, during reminder=$duringReminder)",
    async ({ mode, duringReminder }) => {
      const registry = new Registry();
      registry.addNamedOrchestrator("Reminder", async function* (ctx) {
        let approval = ctx.waitForExternalEvent("Approval");
        const reminder = ctx.createTimer(60);
        const winner: Task<unknown> = yield whenAny([approval, reminder]);
        if (winner === reminder) {
          if (mode === "cancel") approval.cancel?.();
          yield ctx.callActivity("SendReminder");
          if (mode !== "reuse") approval = ctx.waitForExternalEvent("approval");
        }
        const value: string = yield approval;
        return { value, canceled: approval.cancel?.(), result: approval.getResult() };
      });

      const deadline = new Date(60_000);
      const history = [
        newOrchestratorStartedEvent(new Date(0)),
        newExecutionStartedEvent("Reminder", TEST_INSTANCE_ID),
        newTimerCreatedEvent(1, deadline),
      ];
      const fired = newTimerFiredEvent(1, deadline);
      const timeout = await new OrchestrationExecutor(registry, testLogger).execute(TEST_INSTANCE_ID, history, [fired]);
      expect(timeout.actions).toHaveLength(1);
      expect(timeout.actions[0].getId()).toBe(2);
      expect(timeout.actions[0].getScheduletask()?.getName()).toBe("SendReminder");

      const sent = newTaskCompletedEvent(2);
      const approval = newEventRaisedEvent("APPROVAL", '"first"');
      const [before, after] = duringReminder ? [approval, sent] : [sent, approval];
      const replay = await new OrchestrationExecutor(registry, testLogger).execute(
        TEST_INSTANCE_ID,
        [...history, fired, newTaskScheduledEvent(2, "SendReminder"), before],
        [after],
      );
      const completed = getAndValidateSingleCompleteOrchestrationAction(replay);
      expect(completed?.getResult()?.getValue()).toBe(
        JSON.stringify({ value: "first", canceled: false, result: "first" }),
      );
    },
  );

  it.each([1, 2])("delivers to the newest live same-name wait after canceling wait %i", async (index) => {
    const registry = new Registry();
    registry.addNamedOrchestrator("Waits", async function* (ctx): ReturnType<TOrchestrator> {
      const waits = ["Approval", "APPROVAL", "approval"].map((name) => ctx.waitForExternalEvent(name));
      const [abandoned] = waits.splice(index, 1);
      abandoned.cancel?.();
      return yield whenAll(waits);
    });

    const history = [newOrchestratorStartedEvent(), newExecutionStartedEvent("Waits", TEST_INSTANCE_ID)];
    const first = newEventRaisedEvent("approval", "0");
    const partial = await new OrchestrationExecutor(registry, testLogger).execute(TEST_INSTANCE_ID, history, [first]);
    expect(partial.actions).toEqual([]);
    const result = await new OrchestrationExecutor(registry, testLogger).execute(
      TEST_INSTANCE_ID,
      [...history, first],
      [newEventRaisedEvent("Approval", "false")],
    );
    expect(getAndValidateSingleCompleteOrchestrationAction(result)?.getResult()?.getValue()).toBe("[false,0]");
  });

  it.each([false, true])("throws a canceled wait into the generator after another yield=%s", async (afterYield) => {
    const registry = new Registry();
    registry.addNamedOrchestrator("Cancel", function* (ctx): Generator<Task<unknown>, unknown, unknown> {
      if (afterYield) yield ctx.waitForExternalEvent("start");
      const wait = ctx.waitForExternalEvent("A");
      wait.cancel?.();
      try {
        yield wait;
        return "unexpected success";
      } catch (error) {
        if (!(error instanceof TaskCancelledError)) throw error;
        return yield ctx.waitForExternalEvent("A");
      }
    });

    const result = await new OrchestrationExecutor(registry, testLogger).execute(TEST_INSTANCE_ID, [], [
      newExecutionStartedEvent("Cancel", TEST_INSTANCE_ID),
      newEventRaisedEvent("start"),
      newEventRaisedEvent("A", '"received"'),
    ]);
    expect(getAndValidateSingleCompleteOrchestrationAction(result)?.getResult()?.getValue()).toBe('"received"');
  });

  it.each(["sibling", "nested race"])(
    "contains cancellation in a losing whenAll while yielding the %s",
    async (target) => {
      const registry = new Registry();
      registry.addNamedOrchestrator("Shared", async function* (ctx): ReturnType<TOrchestrator> {
        const a = ctx.waitForExternalEvent("A");
        const b = ctx.waitForExternalEvent("B");
        const all = whenAll([a, b]);
        yield whenAny([all, ctx.createTimer(1)]);
        a.cancel?.();
        if (target === "sibling") return yield b;

        const winner: Task<unknown> = yield whenAny([all, ctx.waitForExternalEvent("C")]);
        if (winner !== all) return "wrong winner";
        try {
          yield all;
        } catch (error) {
          if (!(error instanceof TaskCancelledError)) throw error;
          return b.getResult();
        }
      });

      const due = new Date(1000);
      const history = [
        newOrchestratorStartedEvent(new Date(0)),
        newExecutionStartedEvent("Shared", TEST_INSTANCE_ID),
        newTimerCreatedEvent(1, due),
        newTimerFiredEvent(1, due),
      ];
      const result = await new OrchestrationExecutor(registry, testLogger).execute(TEST_INSTANCE_ID, history, [
        newEventRaisedEvent("B", '"B1"'),
      ]);
      expect(getAndValidateSingleCompleteOrchestrationAction(result)?.getResult()?.getValue()).toBe('"B1"');
    },
  );

  it("should test that an orchestration can receive an event that arrives earlier than expected", async () => {
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      yield ctx.createTimer(new Date(ctx.currentUtcDateTime.getTime() + 24 * 60 * 60 * 1000));
      const res = yield ctx.waitForExternalEvent("my_event");
      return res;
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);

    let oldEvents: any[] = [];
    let newEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID),
      newEventRaisedEvent("my_event", "42"),
    ];

    // Execute the orchestration
    // It should be in a running state waiting for the timer to fire
    let executor = new OrchestrationExecutor(registry, testLogger);
    let result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    expect(result.actions.length).toBe(1);
    expect(result.actions[0].hasCreatetimer()).toBeTruthy();

    // Complete the timer task
    // The orchestration should move to the waitForExternalEvent step now which should
    // then complete immediately because the event was buffered in the old event history
    const timerDueTime = new Date(Date.now() + 1 * 24 * 60 * 60 * 1000);
    newEvents.push(newTimerCreatedEvent(1, timerDueTime));
    oldEvents = newEvents;
    newEvents = [newTimerFiredEvent(1, timerDueTime)];
    executor = new OrchestrationExecutor(registry, testLogger);
    result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual("42");
  });

  it("should test that an orchestration can be suspended and resumed", async () => {
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const res = yield ctx.waitForExternalEvent("my_event");
      return res;
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);

    const oldEvents = [newOrchestratorStartedEvent(), newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)];

    let newEvents = [newSuspendEvent(), newEventRaisedEvent("my_event", "42")];

    // Execute the orchestration
    // It should be in a running state because it was suspended prior
    // to the processing the event raised event
    let executor = new OrchestrationExecutor(registry, testLogger);
    let result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    expect(result.actions.length).toBe(0);

    // Resume the orchestration, it should complete successfully
    oldEvents.push(...newEvents);
    newEvents = [newResumeEvent()];
    executor = new OrchestrationExecutor(registry, testLogger);
    result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual("42");
  });

  it("should not enter an infinite loop when buffered events include a second suspend", async () => {
    // This test verifies two fixes working together:
    // 1. isSuspendable now excludes ExecutionSuspended, so a second suspend
    //    is processed immediately (as a no-op) rather than being buffered.
    // 2. handleExecutionResumed snapshots the buffer before iterating,
    //    preventing any re-entrant modification from causing an infinite loop.
    //
    // Without these fixes, a buffered SUSPEND event would set _isSuspended=true
    // during iteration, causing subsequent events to be re-pushed onto the same
    // array, creating an infinite loop that hangs the worker.
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const res1 = yield ctx.waitForExternalEvent("event1");
      const res2 = yield ctx.waitForExternalEvent("event2");
      return [res1, res2];
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);

    const oldEvents = [newOrchestratorStartedEvent(), newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)];

    // Suspend, buffer an event, suspend again, buffer another event
    let newEvents = [
      newSuspendEvent(),
      newEventRaisedEvent("event1", JSON.stringify("val1")),
      newSuspendEvent(),
      newEventRaisedEvent("event2", JSON.stringify("val2")),
    ];

    let executor = new OrchestrationExecutor(registry, testLogger);
    let result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    // Both events are buffered; second suspend is processed immediately (no-op)
    expect(result.actions.length).toBe(0);

    // Resume: both buffered events are delivered, orchestration completes
    oldEvents.push(...newEvents);
    newEvents = [newResumeEvent()];

    executor = new OrchestrationExecutor(registry, testLogger);
    result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual(JSON.stringify(["val1", "val2"]));
  });

  it("should treat ExecutionSuspended as non-suspendable so it is never buffered", async () => {
    // Verify that the isSuspendable function correctly excludes
    // ExecutionSuspended events from being buffered, providing
    // defense-in-depth against the infinite loop scenario.
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const res = yield ctx.waitForExternalEvent("my_event");
      return res;
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);

    const oldEvents = [newOrchestratorStartedEvent(), newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)];

    // Suspend, then immediately suspend again (the second suspend should be processed immediately, not buffered)
    // Then an event arrives while suspended, followed by resume
    const newEvents = [
      newSuspendEvent(),
      newSuspendEvent(),
      newEventRaisedEvent("my_event", JSON.stringify("hello")),
      newResumeEvent(),
    ];

    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual(JSON.stringify("hello"));
  });

  it("should test that an orchestration can be terminated before it completes", async () => {
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const res = yield ctx.waitForExternalEvent("my_event");
      return res;
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);

    const oldEvents = [newOrchestratorStartedEvent(), newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)];

    const newEvents = [newTerminatedEvent(JSON.stringify("terminated!")), newEventRaisedEvent("my_event", "42")];

    // Execute the orchestration
    // It should be in a running state waiting for an external event
    let executor = new OrchestrationExecutor(registry, testLogger);
    let result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    executor = new OrchestrationExecutor(registry, testLogger);
    result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_TERMINATED);
    expect(completeAction?.getResult()?.getValue()).toEqual(JSON.stringify("terminated!"));
  });

  it("should match external event names case-insensitively across waitForExternalEvent and handleEventRaised", async () => {
    // Regression test: waitForExternalEvent must use toLowerCase() (not toLocaleLowerCase())
    // to stay consistent with handleEventRaised, which uses toLowerCase().
    // Using toLocaleLowerCase() causes mismatches in locales where the two differ (e.g., Turkish).
    const testCases = [
      { waitName: "MY_EVENT", raiseName: "my_event" },
      { waitName: "my_event", raiseName: "MY_EVENT" },
      { waitName: "My_Event", raiseName: "MY_EVENT" },
      { waitName: "ITEM_UPDATED", raiseName: "item_updated" },
    ];

    for (const { waitName, raiseName } of testCases) {
      const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
        const res = yield ctx.waitForExternalEvent(waitName);
        return res;
      };

      const registry = new Registry();
      const orchestratorName = registry.addOrchestrator(orchestrator);

      let oldEvents: any[] = [];
      let newEvents = [newOrchestratorStartedEvent(), newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)];

      // First execution: orchestration waits for the event
      let executor = new OrchestrationExecutor(registry, testLogger);
      let result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
      expect(result.actions.length).toBe(0);

      // Second execution: send event with different casing — should still match
      oldEvents = newEvents;
      newEvents = [newEventRaisedEvent(raiseName, '"data"')];
      executor = new OrchestrationExecutor(registry, testLogger);
      result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(
        pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED,
      );
      expect(completeAction?.getResult()?.getValue()).toEqual('"data"');
    }
  });

  it("should match buffered external events case-insensitively when event arrives before waitForExternalEvent", async () => {
    // When an event is buffered (arrives before waitForExternalEvent), the executor stores it
    // using toLowerCase(). waitForExternalEvent must also use toLowerCase() to find it.
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      yield ctx.createTimer(new Date(ctx.currentUtcDateTime.getTime() + 24 * 60 * 60 * 1000));
      const res = yield ctx.waitForExternalEvent("MY_EVENT");
      return res;
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);

    let oldEvents: any[] = [];
    let newEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID),
      newEventRaisedEvent("my_event", '"buffered_value"'),
    ];

    // First execution: event arrives early and is buffered; orchestration waits for timer
    let executor = new OrchestrationExecutor(registry, testLogger);
    let result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    expect(result.actions.length).toBe(1);
    expect(result.actions[0].hasCreatetimer()).toBeTruthy();

    // Complete the timer — orchestration should find the buffered event despite different casing
    const timerDueTime = new Date(Date.now() + 1 * 24 * 60 * 60 * 1000);
    newEvents.push(newTimerCreatedEvent(1, timerDueTime));
    oldEvents = newEvents;
    newEvents = [newTimerFiredEvent(1, timerDueTime)];
    executor = new OrchestrationExecutor(registry, testLogger);
    result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(
      pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED,
    );
    expect(completeAction?.getResult()?.getValue()).toEqual('"buffered_value"');
  });

  it("should match event names correctly even when toLocaleLowerCase diverges (Turkish-I simulation)", async () => {
    // This test simulates the Turkish locale bug by monkey-patching toLocaleLowerCase so
    // "I" maps to "ı" (dotless-i) instead of "i". Before the fix, waitForExternalEvent used
    // toLocaleLowerCase() and handleEventRaised used toLowerCase(), so "ITEM" would normalize
    // to "ıtem" vs "item" — a mismatch that hangs the orchestration forever.
    // After the fix both sides use toLowerCase(), so the monkey-patch has no effect.
    const original = String.prototype.toLocaleLowerCase;
    // Simulate Turkish locale: uppercase I → dotless-i ı
    String.prototype.toLocaleLowerCase = function (this: string) {
      return this.replace(/I/g, "ı").replace(/[A-Z]/g, (c) => c.toLowerCase());
    };

    try {
      const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
        // "ITEM_UPDATED" contains "I" — toLocaleLowerCase would give "ıtem_updated"
        const res = yield ctx.waitForExternalEvent("ITEM_UPDATED");
        return res;
      };

      const registry = new Registry();
      const orchestratorName = registry.addOrchestrator(orchestrator);

      // First execution: orchestration starts waiting
      let executor = new OrchestrationExecutor(registry, testLogger);
      let result = await executor.execute(
        TEST_INSTANCE_ID,
        [],
        [newOrchestratorStartedEvent(), newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)],
      );
      expect(result.actions.length).toBe(0);

      // Second execution: raise event with lowercase "item_updated" — toLowerCase() normalizes
      // both sides to "item_updated" so they match; toLocaleLowerCase() would give "ıtem_updated"
      // on the wait side and "item_updated" on the raise side — a mismatch.
      executor = new OrchestrationExecutor(registry, testLogger);
      result = await executor.execute(
        TEST_INSTANCE_ID,
        [newOrchestratorStartedEvent(), newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)],
        [newEventRaisedEvent("item_updated", '"ok"')],
      );

      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(
        pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED,
      );
      expect(completeAction?.getResult()?.getValue()).toEqual('"ok"');
    } finally {
      String.prototype.toLocaleLowerCase = original;
    }
  });

  it("should fail the orchestration when waitForExternalEvent is called with an empty name", async () => {
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      const res = yield ctx.waitForExternalEvent("");
      return res;
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);

    const newEvents = [newOrchestratorStartedEvent(), newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)];

    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, [], newEvents);

    // The orchestration should fail because waitForExternalEvent throws on empty name
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(
      pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED,
    );
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain(
      "'name' is required and cannot be empty",
    );
  });

  it("should be able to continue-as-new", async () => {
    for (const saveEvent of [true, false]) {
      const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, input: number): any {
        yield ctx.createTimer(new Date(ctx.currentUtcDateTime.getTime() + 1 * 24 * 60 * 60 * 1000));
        ctx.continueAsNew(input + 1, saveEvent);
      };

      const registry = new Registry();
      const orchestratorName = registry.addOrchestrator(orchestrator);

      const oldEvents = [
        newOrchestratorStartedEvent(),
        newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID, "1"),
        newEventRaisedEvent("my_event", "42"),
        newEventRaisedEvent("my_event", "43"),
        newEventRaisedEvent("my_event", "44"),
        newTimerCreatedEvent(1, new Date(Date.now() + 1 * 24 * 60 * 60 * 1000)),
      ];

      const newEvents = [newTimerFiredEvent(1, new Date(Date.now() + 1 * 24 * 60 * 60 * 1000))];

      // Execute the orchestration, it should be in a running state waiting for the timer to fire
      const executor = new OrchestrationExecutor(registry, testLogger);
      const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(
        pb.OrchestrationStatus.ORCHESTRATION_STATUS_CONTINUED_AS_NEW,
      );
      expect(completeAction?.getResult()?.getValue()).toEqual(JSON.stringify(2));
      expect(completeAction?.getCarryovereventsList()?.length).toEqual(saveEvent ? 3 : 0);
      expect(completeAction?.getNewversion()).toBeUndefined();

      for (let i = 0; i < (completeAction?.getCarryovereventsList()?.length ?? 0); i++) {
        const event = completeAction?.getCarryovereventsList()[i];

        // TODO: Should we check this with Typescript? As class typings are harder to detect
        // expect(typeof event).toEqual(pb.HistoryEvent);

        expect(event?.hasEventraised());
        expect(event?.getEventraised()?.getName()?.toLocaleLowerCase()).toEqual("my_event");
        expect(event?.getEventraised()?.getInput()?.getValue()).toEqual(JSON.stringify(42 + i));
      }
    }
  });

  it.each([true, false])(
    "routes trailing events into the continue-as-new action with saveEvents=%s",
    async (saveEvents) => {
      const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
        yield whenAny([ctx.waitForExternalEvent("rotate"), ctx.waitForExternalEvent("message")]);
        ctx.continueAsNew(2, saveEvents);
      };
      const registry = new Registry();
      const name = registry.addOrchestrator(orchestrator);
      const oldEvents = [newOrchestratorStartedEvent(), newExecutionStartedEvent(name, TEST_INSTANCE_ID)];
      const newEvents = [
        newEventRaisedEvent("rotate", "null"),
        newEventRaisedEvent("MESSAGE", "false"),
        newEventRaisedEvent("message", "0"),
      ];
      const result = await new OrchestrationExecutor(registry, testLogger).execute(
        TEST_INSTANCE_ID,
        oldEvents,
        newEvents,
      );
      const complete = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(complete?.getOrchestrationstatus()).toBe(pb.OrchestrationStatus.ORCHESTRATION_STATUS_CONTINUED_AS_NEW);
      expect(complete?.getResult()?.getValue()).toBe("2");
      expect(
        complete
          ?.getCarryovereventsList()
          .map((event) => [event.getEventraised()?.getName(), event.getEventraised()?.getInput()?.getValue()]),
      ).toEqual(
        saveEvents
          ? [
              ["message", "false"],
              ["message", "0"],
            ]
          : [],
      );
    },
  );

  it.each([true, false])(
    "fails on a malformed trailing event after continue-as-new with saveEvents=%s",
    async (saveEvents) => {
      const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
        yield whenAny([ctx.waitForExternalEvent("rotate"), ctx.waitForExternalEvent("message")]);
        ctx.continueAsNew(2, saveEvents);
      };
      const registry = new Registry();
      const name = registry.addOrchestrator(orchestrator);
      const result = await new OrchestrationExecutor(registry, testLogger).execute(
        TEST_INSTANCE_ID,
        [newOrchestratorStartedEvent(), newExecutionStartedEvent(name, TEST_INSTANCE_ID)],
        [newEventRaisedEvent("rotate", "null"), newEventRaisedEvent("message", "not-json")],
      );
      const complete = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(complete?.getOrchestrationstatus()).toBe(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
      expect(complete?.getFailuredetails()?.getErrortype()).toBe("Error");
      expect(complete?.getFailuredetails()?.getErrormessage()).toContain("Failed to parse JSON from StringValue");
      expect(complete?.getCarryovereventsList()).toEqual([]);
    },
  );

  it("should set the new version on a continue-as-new action", async () => {
    const orchestrator: TOrchestrator = async (ctx: OrchestrationContext, input: number) => {
      ctx.continueAsNew(input + 1, false, "2.0.0");
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const newEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID, "1"),
    ];

    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, [], newEvents);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(
      pb.OrchestrationStatus.ORCHESTRATION_STATUS_CONTINUED_AS_NEW,
    );
    expect(completeAction?.getResult()?.getValue()).toEqual(JSON.stringify(2));
    expect(completeAction?.getNewversion()?.getValue()).toEqual("2.0.0");
  });

  it("should test that a fan-out pattern correctly schedules N tasks", async () => {
    const hello = async (_: any, name: string) => {
      return `Hello ${name}`;
    };

    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, count: number): any {
      const tasks: Task<any>[] = [];

      for (let i = 0; i < count; i++) {
        tasks.push(ctx.callActivity(hello, i.toString()));
      }

      const results = yield whenAll(tasks);
      return results;
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(hello);

    const oldEvents: any[] = [];
    const newEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID, "10"),
    ];

    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    // The result should be 10 "taskScheduled" actions with inputs from 0 to 9
    expect(result.actions.length).toEqual(10);

    for (let i = 0; i < 10; i++) {
      expect(result.actions[i].hasScheduletask());
      expect(result.actions[i].getScheduletask()?.getName()).toEqual(activityName);
      expect(result.actions[i].getScheduletask()?.getInput()?.getValue()).toEqual(`"${i}"`);
    }
  });

  it("should test that a fan-in pattern works correctly", async () => {
    const printInt = (_: any, value: number) => {
      return value.toString();
    };

    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const tasks: Task<string>[] = [];

      for (let i = 0; i < 10; i++) {
        tasks.push(ctx.callActivity(printInt, i));
      }

      const results = yield whenAll(tasks);
      return results;
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(printInt);

    const oldEvents = [newOrchestratorStartedEvent(), newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)];

    for (let i = 0; i < 10; i++) {
      oldEvents.push(newTaskScheduledEvent(i + 1, activityName, i.toString()));
    }

    const newEvents: any[] = [];

    for (let i = 0; i < 10; i++) {
      newEvents.push(newTaskCompletedEvent(i + 1, printInt(null, i)));
    }

    // First, test with only the first 5 events
    // we expect the orchestrator to be running
    // it should however return 0 actions, since it is still waiting for the other 5 tasks to complete
    let executor = new OrchestrationExecutor(registry, testLogger);
    let result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents.slice(0, 4));
    expect(result.actions.length).toBe(0);

    // Now test with the full set of new events
    // we expect the orchestration to complete
    executor = new OrchestrationExecutor(registry, testLogger);
    result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual("[0,1,2,3,4,5,6,7,8,9]");
  });

  it("should test that a fan-in completes as failed only after all tasks finish when one fails", async () => {
    const printInt = (_: any, value: number) => {
      return value.toString();
    };

    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const tasks: Task<string>[] = [];

      for (let i = 0; i < 10; i++) {
        tasks.push(ctx.callActivity(printInt, i));
      }

      const results = yield whenAll(tasks);
      return results;
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(printInt);

    const oldEvents = [newOrchestratorStartedEvent(), newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)];

    for (let i = 0; i < 10; i++) {
      oldEvents.push(newTaskScheduledEvent(i + 1, activityName, i.toString()));
    }

    // Wait-all (issue #301): 5 tasks complete successfully, 1 fails, and 4 are still running.
    // The whenAll must NOT go terminal yet — it waits for the 4 outstanding tasks rather than
    // failing immediately (which used to happen under fail-fast).
    const ex = new Error("Kah-BOOOOM!!!");
    const partialEvents: any[] = [];
    for (let i = 0; i < 5; i++) {
      partialEvents.push(newTaskCompletedEvent(i + 1, printInt(null, i)));
    }
    partialEvents.push(newTaskFailedEvent(6, ex));

    const waitingResult = await new OrchestrationExecutor(registry, testLogger).execute(
      TEST_INSTANCE_ID,
      oldEvents,
      partialEvents,
    );
    // Still waiting on tasks 7-10 — no complete action is emitted.
    expect(waitingResult.actions.some((a) => a.hasCompleteorchestration())).toBe(false);
    expect(waitingResult.actions.length).toEqual(0);

    // The remaining 4 tasks now finish (delivered in a later batch). Only now does the whenAll
    // complete — as failed, aggregating the single failure into an AggregateError.
    const remainingEvents: any[] = [];
    for (let i = 6; i < 10; i++) {
      remainingEvents.push(newTaskCompletedEvent(i + 1, printInt(null, i)));
    }

    const result = await new OrchestrationExecutor(registry, testLogger).execute(
      TEST_INSTANCE_ID,
      [...oldEvents, ...partialEvents],
      remainingEvents,
    );

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    // whenAll failures are aggregated — even a single failure is wrapped in an AggregateError.
    expect(completeAction?.getFailuredetails()?.getErrortype()).toEqual("AggregateError");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain(ex.message);
  });

  it("should test that a whenAny pattern works correctly", async () => {
    const hello = (_: any, name: string) => {
      return `Hello ${name}!`;
    };

    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const t1 = ctx.callActivity(hello, "Tokyo");
      const t2 = ctx.callActivity(hello, "Seattle");

      const winner = yield whenAny([t1, t2]);

      if (winner == t1) {
        return t1.getResult();
      } else {
        return t2.getResult();
      }
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(hello);

    // Test 1: Start the orchestration and let it yield on the whenAny
    // this should return 2 actions: a Tokyo Task Schedule and a Seattle Task Schedule
    let oldEvents: any[] = [];
    let newEvents = [newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)];
    let executor = new OrchestrationExecutor(registry, testLogger);
    let result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    expect(result.actions.length).toEqual(2);
    expect(result.actions[0].hasScheduletask()).toBeTruthy();
    expect(result.actions[1].hasScheduletask()).toBeTruthy();

    // The next tests assume that the orchestration has already await at the task.whenAny
    oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID),
      newTaskScheduledEvent(1, activityName, JSON.stringify("Tokyo")),
      newTaskScheduledEvent(2, activityName, JSON.stringify("Seattle")),
    ];

    // Test 2: Complete the "Tokyo" task.
    // the orchestration should now complete with "Hello Tokyo!"
    let encodedOutput = JSON.stringify(hello(null, "Tokyo"));
    newEvents = [newTaskCompletedEvent(1, encodedOutput)];
    executor = new OrchestrationExecutor(registry, testLogger);
    result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    let completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual(encodedOutput);

    // Test 3: Complete the "Seattle" task.
    // the orchestration should now complete with "Hello Tokyo!"
    encodedOutput = JSON.stringify(hello(null, "Seattle"));
    newEvents = [newTaskCompletedEvent(2, encodedOutput)];
    executor = new OrchestrationExecutor(registry, testLogger);
    result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual(encodedOutput);
  });

  // ==================== Retry Tests (shared helpers) ====================

  /**
   * Helper that registers an orchestrator, starts it, and returns the accumulated
   * event log together with a convenience function for replaying subsequent steps.
   */
  async function startOrchestration(
    orchestrator: TOrchestrator,
    input?: unknown,
    startTime?: Date,
  ) {
    const registry = new Registry();
    let name: string;
    try {
      name = registry.addOrchestrator(orchestrator);
    } catch (e: unknown) {
      if (!(e instanceof Error) || e.message !== "A non-empty orchestrator name is required.") {
        throw e;
      }
      // Anonymous inline orchestrators in tests: register with a default name
      name = "testOrchestrator";
      registry.addNamedOrchestrator(name, orchestrator);
    }
    const allEvents = [
      newOrchestratorStartedEvent(startTime),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, input !== undefined ? JSON.stringify(input) : undefined),
    ];

    const result = await new OrchestrationExecutor(registry, testLogger)
      .execute(TEST_INSTANCE_ID, [], allEvents);

    /** Append old-events, create a fresh executor, and replay with newEvents. */
    const replay = async (...oldAndNew: [old: pb.HistoryEvent[], newEvts: pb.HistoryEvent[]]) => {
      const [old, newEvts] = oldAndNew;
      old.forEach((e) => allEvents.push(e));
      return new OrchestrationExecutor(registry, testLogger)
        .execute(TEST_INSTANCE_ID, allEvents, newEvts);
    };

    return { registry, result, allEvents, replay };
  }

  // ==================== Retry Policy Tests ====================
  describe("Retry Policy", () => {
    it("should schedule retry timer when activity fails with retry policy", async () => {
      const { RetryPolicy } = await import("../src/task/retry/retry-policy");

      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext, input: number): any {
          const retryPolicy = new RetryPolicy({
            maxNumberOfAttempts: 3, firstRetryIntervalInMilliseconds: 1000, backoffCoefficient: 1.0,
          });
          return yield ctx.callActivity("flakyActivity", input, { retry: retryPolicy });
        },
        21,
      );

      expect(startResult.actions.length).toBe(1);
      expect(startResult.actions[0].hasScheduletask()).toBe(true);
      expect(startResult.actions[0].getScheduletask()?.getName()).toBe("flakyActivity");

      // Activity fails → should schedule a retry timer
      const result = await replay(
        [newTaskScheduledEvent(1, "flakyActivity")],
        [newTaskFailedEvent(1, new Error("Transient failure"))],
      );

      expect(result.actions.length).toBe(1);
      expect(result.actions[0].hasCreatetimer()).toBe(true);
    });

    it("should complete successfully after retry timer fires and activity succeeds", async () => {
      const { RetryPolicy } = await import("../src/task/retry/retry-policy");

      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext, input: number): any {
          const retryPolicy = new RetryPolicy({
            maxNumberOfAttempts: 3, firstRetryIntervalInMilliseconds: 1000, backoffCoefficient: 1.0,
          });
          return yield ctx.callActivity("flakyActivity", input, { retry: retryPolicy, tags: { env: "test" } });
        },
        21,
        new Date(),
      );

      expect(startResult.actions.length).toBe(1);
      expect(startResult.actions[0].hasScheduletask()).toBe(true);

      // Activity fails → timer created
      let result = await replay(
        [newTaskScheduledEvent(1, "flakyActivity")],
        [newTaskFailedEvent(1, new Error("Transient failure"))],
      );
      expect(result.actions[0].hasCreatetimer()).toBe(true);
      const timerFireAt = result.actions[0].getCreatetimer()?.getFireat()?.toDate();
      expect(timerFireAt).toBeDefined();

      // Timer fires → activity rescheduled with new ID + preserved tags
      result = await replay(
        [newTaskFailedEvent(1, new Error("Transient failure")), newTimerCreatedEvent(2, timerFireAt!)],
        [newTimerFiredEvent(2, timerFireAt!)],
      );
      expect(result.actions[0].hasScheduletask()).toBe(true);
      expect(result.actions[0].getScheduletask()?.getName()).toBe("flakyActivity");
      expect(result.actions[0].getScheduletask()?.getTagsMap().get("env")).toBe("test");
      expect(result.actions[0].getId()).toBe(3);

      // Retried activity completes
      result = await replay(
        [newTimerFiredEvent(2, timerFireAt!), newTaskScheduledEvent(3, "flakyActivity")],
        [newTaskCompletedEvent(3, JSON.stringify(42))],
      );
      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
      expect(completeAction?.getResult()?.getValue()).toEqual(JSON.stringify(42));
    });

    it("should fail after exhausting all retry attempts", async () => {
      const { RetryPolicy } = await import("../src/task/retry/retry-policy");

      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext, input: number): any {
          const retryPolicy = new RetryPolicy({
            maxNumberOfAttempts: 2, firstRetryIntervalInMilliseconds: 100, backoffCoefficient: 1.0,
          });
          return yield ctx.callActivity("alwaysFailsActivity", input, { retry: retryPolicy });
        },
        21,
        new Date(),
      );

      expect(startResult.actions[0].hasScheduletask()).toBe(true);

      // First failure → timer
      let result = await replay(
        [newTaskScheduledEvent(1, "alwaysFailsActivity")],
        [newTaskFailedEvent(1, new Error("Failure 1"))],
      );
      expect(result.actions[0].hasCreatetimer()).toBe(true);
      const timerFireAt = result.actions[0].getCreatetimer()?.getFireat()?.toDate();

      // Timer fires → rescheduled
      result = await replay(
        [newTaskFailedEvent(1, new Error("Failure 1")), newTimerCreatedEvent(2, timerFireAt!)],
        [newTimerFiredEvent(2, timerFireAt!)],
      );
      expect(result.actions[0].hasScheduletask()).toBe(true);

      // Second failure → max attempts exhausted → orchestration fails
      result = await replay(
        [newTimerFiredEvent(2, timerFireAt!), newTaskScheduledEvent(3, "alwaysFailsActivity")],
        [newTaskFailedEvent(3, new Error("Failure 2"))],
      );
      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    });
  });

  // ==================== Retry Handler Tests ====================
  describe("Retry Handler (AsyncRetryHandler)", () => {
    it("should reschedule activity when retry handler returns true", async () => {
      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext, input: number): any {
          const retryHandler = async (retryCtx: any) => retryCtx.lastAttemptNumber < 3;
          return yield ctx.callActivity("flakyActivity", input, { retry: retryHandler });
        },
        21,
      );

      expect(startResult.actions[0].hasScheduletask()).toBe(true);
      expect(startResult.actions[0].getScheduletask()?.getName()).toBe("flakyActivity");

      // Activity fails → handler returns true → rescheduled immediately (no timer)
      const result = await replay(
        [newTaskScheduledEvent(1, "flakyActivity")],
        [newTaskFailedEvent(1, new Error("Transient failure"))],
      );
      expect(result.actions.length).toBe(1);
      expect(result.actions[0].hasScheduletask()).toBe(true);
      expect(result.actions[0].getScheduletask()?.getName()).toBe("flakyActivity");
    });

    it("should complete successfully after retry handler reschedules and activity succeeds", async () => {
      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext, input: number): any {
          const retryHandler = async (retryCtx: any) => retryCtx.lastAttemptNumber < 5;
          return yield ctx.callActivity("flakyActivity", input, { retry: retryHandler, tags: { env: "test" } });
        },
        21,
        new Date(),
      );

      expect(startResult.actions[0].hasScheduletask()).toBe(true);

      // Activity fails → rescheduled immediately with new ID + preserved tags
      let result = await replay(
        [newTaskScheduledEvent(1, "flakyActivity")],
        [newTaskFailedEvent(1, new Error("Transient failure"))],
      );
      expect(result.actions[0].hasScheduletask()).toBe(true);
      expect(result.actions[0].getScheduletask()?.getTagsMap().get("env")).toBe("test");
      expect(result.actions[0].getId()).toBe(2);

      // Retried activity completes
      result = await replay(
        [newTaskFailedEvent(1, new Error("Transient failure")), newTaskScheduledEvent(2, "flakyActivity")],
        [newTaskCompletedEvent(2, JSON.stringify(42))],
      );
      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
      expect(completeAction?.getResult()?.getValue()).toEqual(JSON.stringify(42));
    });

    it("should fail when retry handler returns false", async () => {
      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext): any {
          const retryHandler = async (retryCtx: any) => retryCtx.lastFailure.errorType !== "PermanentError";
          return yield ctx.callActivity("failingActivity", undefined, { retry: retryHandler });
        },
      );

      expect(startResult.actions[0].hasScheduletask()).toBe(true);

      // Activity fails with PermanentError → handler returns false → orchestration fails
      const failureDetails = new pb.TaskFailureDetails();
      failureDetails.setErrortype("PermanentError");
      failureDetails.setErrormessage("This is permanent");

      const result = await replay(
        [newTaskScheduledEvent(1, "failingActivity")],
        [newTaskFailedEvent(1, new Error("This is permanent"), failureDetails)],
      );
      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    });

    it("should handle sub-orchestration retry with handler", async () => {
      const { registry, result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext, input: number): any {
          const retryHandler = async (retryCtx: any) => retryCtx.lastAttemptNumber < 3;
          return yield ctx.callSubOrchestrator("subOrch", input, { retry: retryHandler });
        },
        21,
      );
      registry.addNamedOrchestrator("subOrch", async function* () { yield; });

      expect(startResult.actions[0].hasCreatesuborchestration()).toBe(true);

      // Sub-orchestration fails → rescheduled immediately
      let result = await replay(
        [newSubOrchestrationCreatedEvent(1, "subOrch", "sub-orch-1")],
        [newSubOrchestrationFailedEvent(1, new Error("Sub-orch failed"))],
      );
      expect(result.actions[0].hasCreatesuborchestration()).toBe(true);

      // Retried sub-orchestration completes
      result = await replay(
        [newSubOrchestrationFailedEvent(1, new Error("Sub-orch failed")), newSubOrchestrationCreatedEvent(2, "subOrch", "sub-orch-2")],
        [newSubOrchestrationCompletedEvent(2, JSON.stringify(42))],
      );
      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
      expect(completeAction?.getResult()?.getValue()).toEqual(JSON.stringify(42));
    });

    it("should fail after handler returns false on third attempt", async () => {
      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext): any {
          const retryHandler = async (retryCtx: any) => retryCtx.lastAttemptNumber < 3;
          return yield ctx.callActivity("flakyActivity", undefined, { retry: retryHandler });
        },
      );

      expect(startResult.actions[0].hasScheduletask()).toBe(true);

      // Failure 1 → rescheduled (attempt 1 < 3)
      let result = await replay(
        [newTaskScheduledEvent(1, "flakyActivity")],
        [newTaskFailedEvent(1, new Error("Failure 1"))],
      );
      expect(result.actions[0].hasScheduletask()).toBe(true);

      // Failure 2 → rescheduled (attempt 2 < 3)
      result = await replay(
        [newTaskFailedEvent(1, new Error("Failure 1")), newTaskScheduledEvent(2, "flakyActivity")],
        [newTaskFailedEvent(2, new Error("Failure 2"))],
      );
      expect(result.actions[0].hasScheduletask()).toBe(true);

      // Failure 3 → handler returns false (3 < 3 is false) → orchestration fails
      result = await replay(
        [newTaskFailedEvent(2, new Error("Failure 2")), newTaskScheduledEvent(3, "flakyActivity")],
        [newTaskFailedEvent(3, new Error("Failure 3"))],
      );
      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    });

    it("should fail the task (not retry) when retry handler returns undefined", async () => {
      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext): any {
          // Cast to bypass TypeScript — simulates a JavaScript consumer or a handler
          // with a code path that omits a return statement
          const retryHandler = (async (_retryCtx: any) => {
            // Intentionally missing return statement
          }) as any;
          return yield ctx.callActivity("flakyActivity", undefined, { retry: retryHandler });
        },
      );

      expect(startResult.actions[0].hasScheduletask()).toBe(true);

      // Activity fails → handler returns undefined → should NOT retry, task should fail
      const result = await replay(
        [newTaskScheduledEvent(1, "flakyActivity")],
        [newTaskFailedEvent(1, new Error("Activity error"))],
      );
      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    });

    it("should fail the task (not retry) when retry handler returns null", async () => {
      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext): any {
          const retryHandler = async (_retryCtx: any) => {
            return null as any;
          };
          return yield ctx.callActivity("flakyActivity", undefined, { retry: retryHandler });
        },
      );

      expect(startResult.actions[0].hasScheduletask()).toBe(true);

      // Activity fails → handler returns null → should NOT retry, task should fail
      const result = await replay(
        [newTaskScheduledEvent(1, "flakyActivity")],
        [newTaskFailedEvent(1, new Error("Activity error"))],
      );
      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    });

    it("should create a retry timer when retry handler returns a positive delay", async () => {
      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext): any {
          const retryHandler = async (_retryCtx: any) => {
            return 5000; // Retry after 5 seconds
          };
          return yield ctx.callActivity("flakyActivity", undefined, { retry: retryHandler });
        },
      );

      expect(startResult.actions[0].hasScheduletask()).toBe(true);

      // Activity fails → handler returns 5000 → should create a timer
      const result = await replay(
        [newTaskScheduledEvent(1, "flakyActivity")],
        [newTaskFailedEvent(1, new Error("Transient failure"))],
      );
      expect(result.actions.length).toBe(1);
      expect(result.actions[0].hasCreatetimer()).toBe(true);
    });

    it("should retry immediately when retry handler returns 0", async () => {
      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext): any {
          const retryHandler = async (_retryCtx: any) => {
            return 0; // Retry immediately via zero delay
          };
          return yield ctx.callActivity("flakyActivity", undefined, { retry: retryHandler });
        },
      );

      expect(startResult.actions[0].hasScheduletask()).toBe(true);

      // Activity fails → handler returns 0 → should reschedule immediately (no timer)
      const result = await replay(
        [newTaskScheduledEvent(1, "flakyActivity")],
        [newTaskFailedEvent(1, new Error("Transient failure"))],
      );
      expect(result.actions.length).toBe(1);
      expect(result.actions[0].hasScheduletask()).toBe(true);
      expect(result.actions[0].getScheduletask()?.getName()).toBe("flakyActivity");
    });

    it("should fail the task when retry handler returns NaN", async () => {
      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext): any {
          const retryHandler = async (_retryCtx: any) => {
            return NaN;
          };
          return yield ctx.callActivity("flakyActivity", undefined, { retry: retryHandler });
        },
      );

      expect(startResult.actions[0].hasScheduletask()).toBe(true);

      // Activity fails → handler returns NaN → should NOT retry
      const result = await replay(
        [newTaskScheduledEvent(1, "flakyActivity")],
        [newTaskFailedEvent(1, new Error("Activity error"))],
      );
      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    });

    it("should fail the task when retry handler returns Infinity", async () => {
      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext): any {
          const retryHandler = async (_retryCtx: any) => {
            return Infinity;
          };
          return yield ctx.callActivity("flakyActivity", undefined, { retry: retryHandler });
        },
      );

      expect(startResult.actions[0].hasScheduletask()).toBe(true);

      // Activity fails → handler returns Infinity → should NOT retry
      const result = await replay(
        [newTaskScheduledEvent(1, "flakyActivity")],
        [newTaskFailedEvent(1, new Error("Activity error"))],
      );
      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    });

    it("should fail the task (not crash orchestration) when retry handler throws an exception", async () => {
      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext): any {
          const retryHandler = async (_retryCtx: any) => {
            throw new Error("Handler exploded!");
          };
          return yield ctx.callActivity("flakyActivity", undefined, { retry: retryHandler });
        },
      );

      expect(startResult.actions[0].hasScheduletask()).toBe(true);

      // Activity fails → handler throws → should NOT retry, task should fail with original error
      const result = await replay(
        [newTaskScheduledEvent(1, "flakyActivity")],
        [newTaskFailedEvent(1, new Error("Original activity error"))],
      );
      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      // The orchestration fails with the original task error, not the handler exception
      expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
      expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("Original activity error");
    });

    it("should allow orchestrator to catch TaskFailedError when retry handler throws", async () => {
      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext): any {
          const retryHandler = async (_retryCtx: any) => {
            throw new Error("Handler exploded!");
          };
          try {
            yield ctx.callActivity("flakyActivity", undefined, { retry: retryHandler });
          } catch (e: any) {
            return "caught: " + e.message;
          }
        },
      );

      expect(startResult.actions[0].hasScheduletask()).toBe(true);

      // Activity fails → handler throws → task fails → orchestrator catches the error
      const result = await replay(
        [newTaskScheduledEvent(1, "flakyActivity")],
        [newTaskFailedEvent(1, new Error("Original activity error"))],
      );
      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
      expect(completeAction?.getResult()?.getValue()).toContain("Original activity error");
    });

    it("should fail the task (not crash orchestration) when handleFailure predicate throws", async () => {
      const { RetryPolicy } = await import("../src/task/retry/retry-policy");

      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext): any {
          const retryPolicy = new RetryPolicy({
            maxNumberOfAttempts: 3,
            firstRetryIntervalInMilliseconds: 1000,
            handleFailure: (_failure: any) => {
              throw new Error("Predicate exploded!");
            },
          });
          return yield ctx.callActivity("flakyActivity", undefined, { retry: retryPolicy });
        },
      );

      expect(startResult.actions[0].hasScheduletask()).toBe(true);

      // Activity fails → handleFailure throws → should NOT retry, task should fail with original error
      const result = await replay(
        [newTaskScheduledEvent(1, "flakyActivity")],
        [newTaskFailedEvent(1, new Error("Original activity error"))],
      );
      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
      expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("Original activity error");
    });

    it("should allow orchestrator to catch TaskFailedError when handleFailure predicate throws", async () => {
      const { RetryPolicy } = await import("../src/task/retry/retry-policy");

      const { result: startResult, replay } = await startOrchestration(
        async function* (ctx: OrchestrationContext): any {
          const retryPolicy = new RetryPolicy({
            maxNumberOfAttempts: 3,
            firstRetryIntervalInMilliseconds: 1000,
            handleFailure: (_failure: any) => {
              throw new Error("Predicate exploded!");
            },
          });
          try {
            yield ctx.callActivity("flakyActivity", undefined, { retry: retryPolicy });
          } catch (e: any) {
            return "caught: " + e.message;
          }
        },
      );

      expect(startResult.actions[0].hasScheduletask()).toBe(true);

      // Activity fails → predicate throws → task fails → orchestrator catches the error
      const result = await replay(
        [newTaskScheduledEvent(1, "flakyActivity")],
        [newTaskFailedEvent(1, new Error("Original activity error"))],
      );
      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
      expect(completeAction?.getResult()?.getValue()).toContain("Original activity error");
    });
  });

  it("should complete immediately when whenAll is called with an empty task array", async () => {
    const orchestrator: TOrchestrator = async function* (_ctx: OrchestrationContext): any {
      const results = yield whenAll([]);
      return results;
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);

    const oldEvents: any[] = [];
    const newEvents = [newOrchestratorStartedEvent(), newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)];

    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    // The orchestration should complete immediately with an empty array result
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual(JSON.stringify([]));
  });

  it("should complete when whenAll with empty array is followed by more work", async () => {
    const hello = (_: any, name: string) => `Hello ${name}!`;

    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const emptyResults = yield whenAll([]);
      const activityResult = yield ctx.callActivity(hello, "World");
      return { emptyResults, activityResult };
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(hello);

    // First execution: should schedule the activity after completing whenAll([])
    const oldEvents: any[] = [];
    const newEvents = [newOrchestratorStartedEvent(), newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)];

    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    // The whenAll([]) should complete, then an activity should be scheduled
    expect(result.actions.length).toEqual(1);
    expect(result.actions[0].hasScheduletask()).toBeTruthy();
    expect(result.actions[0].getScheduletask()?.getName()).toEqual(activityName);
  });

  it("should throw when whenAny is called with an empty task array", () => {
    expect(() => whenAny([])).toThrow("whenAny requires at least one task");
  });

  it("should fail whenAll correctly when the failing task is the last to complete", async () => {
    const printInt = (_: any, value: number) => {
      return value.toString();
    };

    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const tasks: Task<string>[] = [];

      for (let i = 0; i < 3; i++) {
        tasks.push(ctx.callActivity(printInt, i));
      }

      const results = yield whenAll(tasks);
      return results;
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(printInt);

    const oldEvents = [newOrchestratorStartedEvent(), newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)];

    for (let i = 0; i < 3; i++) {
      oldEvents.push(newTaskScheduledEvent(i + 1, activityName, i.toString()));
    }

    // First two tasks succeed, last task fails
    const ex = new Error("Last task failed");
    const newEvents: any[] = [
      newTaskCompletedEvent(1, printInt(null, 0)),
      newTaskCompletedEvent(2, printInt(null, 1)),
      newTaskFailedEvent(3, ex),
    ];

    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    // whenAll aggregates failures into an AggregateError (always, even for one failure).
    expect(completeAction?.getFailuredetails()?.getErrortype()).toEqual("AggregateError");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain(ex.message);
  });

  it("should complete whenAll as failed after all tasks finish when one task fails", async () => {
    const printInt = (_: any, value: number) => {
      return value.toString();
    };

    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const tasks: Task<string>[] = [];

      for (let i = 0; i < 3; i++) {
        tasks.push(ctx.callActivity(printInt, i));
      }

      const results = yield whenAll(tasks);
      return results;
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(printInt);

    const oldEvents = [newOrchestratorStartedEvent(), newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)];

    for (let i = 0; i < 3; i++) {
      oldEvents.push(newTaskScheduledEvent(i + 1, activityName, i.toString()));
    }

    // First task fails; the remaining tasks complete in the same batch. Under wait-all the
    // whenAll completes as failed only once every task is terminal, aggregating the failure.
    const ex = new Error("First task failed");
    const newEvents: any[] = [
      newTaskFailedEvent(1, ex),
      newTaskCompletedEvent(2, printInt(null, 1)),
      newTaskCompletedEvent(3, printInt(null, 2)),
    ];

    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    expect(completeAction?.getFailuredetails()?.getErrortype()).toEqual("AggregateError");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain(ex.message);
  });

  it("should preserve orchestration result when whenAll failure is caught and other tasks complete", async () => {
    const printInt = (_: any, value: number) => {
      return value.toString();
    };

    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const tasks: Task<string>[] = [];

      for (let i = 0; i < 3; i++) {
        tasks.push(ctx.callActivity(printInt, i));
      }

      try {
        yield whenAll(tasks);
      } catch {
        // Intentionally catch the failure and return a fallback result
        return "handled";
      }
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(printInt);

    const oldEvents = [newOrchestratorStartedEvent(), newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID)];

    for (let i = 0; i < 3; i++) {
      oldEvents.push(newTaskScheduledEvent(i + 1, activityName, i.toString()));
    }

    // First task fails; the remaining tasks complete in the same batch. The failure is caught
    // by the orchestrator once the whenAll completes (as failed) after all tasks are terminal.
    const ex = new Error("One task failed");
    const newEvents: any[] = [
      newTaskFailedEvent(1, ex),
      newTaskCompletedEvent(2, printInt(null, 1)),
      newTaskCompletedEvent(3, printInt(null, 2)),
    ];

    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual(JSON.stringify("handled"));
  });

  it("should keep waiting until all whenAll siblings fail across separate event batches (issue #301)", async () => {
    // Regression for issue #301: when a whenAll fan-out has multiple failing siblings whose
    // TaskFailed events arrive in separate batches, the whenAll must NOT go terminal on the
    // first failure. If it did, the orchestration would go terminal early and the later
    // sibling's TaskFailed would be dropped against a terminal instance, leaving a bare
    // TaskScheduled with no completion — which is what deadlocks on rewind.
    const printInt = (_: any, value: number) => value.toString();

    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const a = ctx.callActivity(printInt, 0);
      const b = ctx.callActivity(printInt, 1);
      return yield whenAll([a, b]);
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(printInt);

    const scheduledHistory = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID),
      newTaskScheduledEvent(1, activityName, "0"),
      newTaskScheduledEvent(2, activityName, "1"),
    ];

    const firstFailure = new Error("first activity failed");
    const secondFailure = new Error("second activity failed");

    // Batch 1: only the first sibling fails. The whenAll is still waiting on the second
    // sibling, so the orchestration must NOT emit any complete action.
    const batch1 = await new OrchestrationExecutor(registry, testLogger).execute(
      TEST_INSTANCE_ID,
      scheduledHistory,
      [newTaskFailedEvent(1, firstFailure)],
    );
    expect(batch1.actions.some((a) => a.hasCompleteorchestration())).toBe(false);
    expect(batch1.actions.length).toEqual(0);

    // Batch 2: the second sibling fails too (delivered in a later batch, with batch 1 now part
    // of the replayed history). Only now does the whenAll complete — as failed, aggregating BOTH
    // sibling failures into an AggregateError whose message inlines every child message.
    const batch2 = await new OrchestrationExecutor(registry, testLogger).execute(
      TEST_INSTANCE_ID,
      [...scheduledHistory, newTaskFailedEvent(1, firstFailure)],
      [newTaskFailedEvent(2, secondFailure)],
    );

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(batch2);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    expect(completeAction?.getFailuredetails()?.getErrortype()).toEqual("AggregateError");
    // BOTH siblings' failures are captured (proving neither TaskFailed was dropped): the
    // aggregate message inlines every child message.
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("first activity failed");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("second activity failed");
  });

  it("should complete nested whenAny(whenAll, whenAll) when first inner group finishes", async () => {
    const hello = (_: any, name: string) => {
      return `Hello ${name}!`;
    };

    // Orchestrator: yield whenAny([whenAll([a, b]), whenAll([c, d])])
    // When the first group (a, b) completes, the outer whenAny should resolve
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const group1 = [ctx.callActivity(hello, "a"), ctx.callActivity(hello, "b")];
      const group2 = [ctx.callActivity(hello, "c"), ctx.callActivity(hello, "d")];

      const winner: Task<string[]> = yield whenAny([whenAll(group1), whenAll(group2)]);
      return winner.getResult();
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(hello);

    // First execution: schedules 4 activities
    const oldEvents: any[] = [];
    const newEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID),
    ];
    const executor = new OrchestrationExecutor(registry, testLogger);
    let result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    expect(result.actions.length).toEqual(4);

    // Second execution: replay scheduling, then complete tasks 1 and 2 (first group)
    const replayEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID),
      newTaskScheduledEvent(1, activityName, JSON.stringify("a")),
      newTaskScheduledEvent(2, activityName, JSON.stringify("b")),
      newTaskScheduledEvent(3, activityName, JSON.stringify("c")),
      newTaskScheduledEvent(4, activityName, JSON.stringify("d")),
    ];

    const completionEvents = [
      newTaskCompletedEvent(1, JSON.stringify(hello(null, "a"))),
      newTaskCompletedEvent(2, JSON.stringify(hello(null, "b"))),
    ];

    const executor2 = new OrchestrationExecutor(registry, testLogger);
    result = await executor2.execute(TEST_INSTANCE_ID, replayEvents, completionEvents);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);

    const expectedResult = [hello(null, "a"), hello(null, "b")];
    expect(completeAction?.getResult()?.getValue()).toEqual(JSON.stringify(expectedResult));
  });

  it("should complete nested whenAll(whenAny, whenAny) when both inner tasks finish", async () => {
    const hello = (_: any, name: string) => {
      return `Hello ${name}!`;
    };

    // Orchestrator: yield whenAll([whenAny([a, b]), whenAny([c, d])])
    // Both inner whenAny tasks must complete for the outer whenAll to resolve
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const race1 = [ctx.callActivity(hello, "a"), ctx.callActivity(hello, "b")];
      const race2 = [ctx.callActivity(hello, "c"), ctx.callActivity(hello, "d")];

      const results: Task<any>[] = yield whenAll([whenAny(race1), whenAny(race2)]);
      return results.map((t: Task<any>) => t.getResult());
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(hello);

    // First execution: schedules 4 activities
    const oldEvents: any[] = [];
    const newEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID),
    ];
    const executor = new OrchestrationExecutor(registry, testLogger);
    let result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);
    expect(result.actions.length).toEqual(4);

    // Second execution: replay scheduling, then complete one task from each group
    const replayEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID),
      newTaskScheduledEvent(1, activityName, JSON.stringify("a")),
      newTaskScheduledEvent(2, activityName, JSON.stringify("b")),
      newTaskScheduledEvent(3, activityName, JSON.stringify("c")),
      newTaskScheduledEvent(4, activityName, JSON.stringify("d")),
    ];

    const completionEvents = [
      newTaskCompletedEvent(1, JSON.stringify(hello(null, "a"))),
      newTaskCompletedEvent(3, JSON.stringify(hello(null, "c"))),
    ];

    const executor2 = new OrchestrationExecutor(registry, testLogger);
    result = await executor2.execute(TEST_INSTANCE_ID, replayEvents, completionEvents);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);

    const expectedResult = [hello(null, "a"), hello(null, "c")];
    expect(completeAction?.getResult()?.getValue()).toEqual(JSON.stringify(expectedResult));
  });

  it.each([
    { description: "null", yieldedValue: null as any },
    { description: "undefined", yieldedValue: undefined as any },
  ])(
    "should fail when orchestrator yields $description as its first value",
    async ({ description: _description, yieldedValue }) => {
      // An orchestrator that yields a non-Task value as its first yield should fail with a clear error
      const badOrchestrator: TOrchestrator = async function* (_ctx: OrchestrationContext): any {
        yield yieldedValue;
      };

      const registry = new Registry();
      const name = registry.addOrchestrator(badOrchestrator);
      const newEvents = [
        newOrchestratorStartedEvent(),
        newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
      ];
      const executor = new OrchestrationExecutor(registry, testLogger);
      const result = await executor.execute(TEST_INSTANCE_ID, [], newEvents);
      const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
      expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
      expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("non-Task");
    }
  );

  it("should fail when orchestrator yields a plain object as its first value", async () => {
    // An orchestrator that yields a non-Task object should fail with a clear error
    const badOrchestrator: TOrchestrator = async function* (_ctx: OrchestrationContext): any {
      yield { someProperty: "not a task" };
    };

    const registry = new Registry();
    const name = registry.addOrchestrator(badOrchestrator);
    const newEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
    ];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, [], newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("non-Task");
  });

  it("should fail when orchestrator yields a primitive as its first value", async () => {
    // An orchestrator that yields a primitive (number) instead of a Task should fail
    const badOrchestrator: TOrchestrator = async function* (_ctx: OrchestrationContext): any {
      yield 42;
    };

    const registry = new Registry();
    const name = registry.addOrchestrator(badOrchestrator);
    const newEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
    ];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, [], newEvents);
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("non-Task");
  });

  it("should propagate inner whenAll failure to outer whenAny only after all whenAll children finish", async () => {
    const hello = (_: any, name: string) => {
      return `Hello ${name}!`;
    };

    // Orchestrator: yield whenAny([whenAll([a, b])])
    // Under wait-all, the inner whenAll does NOT fail-fast: it completes (as failed) only once
    // BOTH children are terminal, and only then notifies the outer whenAny. So the outer whenAny
    // completes strictly later than it would have under fail-fast.
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const group = [ctx.callActivity(hello, "a"), ctx.callActivity(hello, "b")];
      const winner: Task<string[]> = yield whenAny([whenAll(group)]);
      return winner.isFailed ? "inner_failed" : "inner_ok";
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(hello);

    const replayEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID),
      newTaskScheduledEvent(1, activityName, JSON.stringify("a")),
      newTaskScheduledEvent(2, activityName, JSON.stringify("b")),
    ];

    const ex = new Error("task a failed");

    // Task 1 fails but task 2 is still outstanding: the inner whenAll must keep waiting, so the
    // outer whenAny — and therefore the orchestration — does NOT complete yet (no complete action).
    const waitingResult = await new OrchestrationExecutor(registry, testLogger).execute(
      TEST_INSTANCE_ID,
      replayEvents,
      [newTaskFailedEvent(1, ex)],
    );
    expect(waitingResult.actions.length).toEqual(0);

    // Task 2 now completes: the inner whenAll completes as failed and notifies the outer whenAny,
    // which resolves with the failed whenAll as its winner. The orchestrator inspects the winner.
    const result = await new OrchestrationExecutor(registry, testLogger).execute(
      TEST_INSTANCE_ID,
      [...replayEvents, newTaskFailedEvent(1, ex)],
      [newTaskCompletedEvent(2, JSON.stringify(hello(null, "b")))],
    );

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual(JSON.stringify("inner_failed"));
  });

  it("should fail the orchestration when a generator catches a task failure and yields a non-Task value", async () => {
    const dummyActivity = async (_: ActivityContext) => {
      // do nothing
    };
    // This orchestrator catches the activity failure but then yields a non-Task value (a plain number)
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      try {
        yield ctx.callActivity(dummyActivity);
      } catch {
        yield 42 as any; // Bug: yielding a non-Task value after catching an exception
      }
      return "done";
    };

    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(dummyActivity);
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
      newTaskScheduledEvent(1, activityName),
    ];
    const ex = new Error("Activity failed");
    const newEvents = [newTaskFailedEvent(1, ex)];
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("non-Task");
  });

  it("should succeed when a generator catches a task failure and yields a valid new Task", async () => {
    const failingActivity = async (_: ActivityContext) => {
      // will fail
    };
    const recoveryActivity = async (_: ActivityContext) => {
      // will succeed
    };
    // This orchestrator catches the activity failure and recovers by calling another activity
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext, _: any): any {
      try {
        yield ctx.callActivity(failingActivity);
      } catch {
        const result = yield ctx.callActivity(recoveryActivity);
        return result;
      }
    };

    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    const failingName = registry.addActivity(failingActivity);
    const recoveryName = registry.addActivity(recoveryActivity);
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
      newTaskScheduledEvent(1, failingName),
    ];
    const ex = new Error("Activity failed");
    const executor = new OrchestrationExecutor(registry, testLogger);

    // First execution turn: the failing activity completes with an error,
    // and the orchestrator catches it and yields a call to recoveryActivity.
    const firstResult = await executor.execute(TEST_INSTANCE_ID, oldEvents, [newTaskFailedEvent(1, ex)]);
    expect(firstResult.actions.length).toBeGreaterThan(0);

    // Second execution turn: the sidecar has persisted TaskScheduled(2) for recoveryActivity,
    // and now the recovery activity completes successfully.
    const oldEventsWithFailureAndRecoverySchedule = [
      ...oldEvents,
      newTaskFailedEvent(1, ex),
      newTaskScheduledEvent(2, recoveryName),
    ];
    const result = await executor.execute(TEST_INSTANCE_ID, oldEventsWithFailureAndRecoverySchedule, [
      newTaskCompletedEvent(2, JSON.stringify("recovered")),
    ]);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual(JSON.stringify("recovered"));
  });

  it("should not produce duplicate completion actions when setFailed is called after setComplete", async () => {
    // Scenario: An orchestrator completes immediately (returns without yielding).
    // During replay, the history has a TaskScheduled event that the orchestrator
    // did NOT produce (simulating a non-determinism situation). The executor
    // calls setComplete when the generator finishes, then the subsequent
    // TaskScheduled event validation fails with a NonDeterminismError.
    // Without the _isComplete guard in setFailed(), this would produce two
    // completion actions (one COMPLETED, one FAILED).
    const immediateOrchestrator: TOrchestrator = async (_ctx: OrchestrationContext) => {
      return "done";
    };

    const registry = new Registry();
    const name = registry.addOrchestrator(immediateOrchestrator);

    // Old events simulate a previous execution that scheduled an activity,
    // but the current code no longer does that (non-determinism).
    const oldEvents = [
      newOrchestratorStartedEvent(new Date()),
      newExecutionStartedEvent(name, TEST_INSTANCE_ID, undefined),
      // This TaskScheduled event has no matching pending action after the
      // orchestrator completes immediately, triggering a NonDeterminismError.
      // Use taskId=99 to avoid colliding with the completeOrchestration action's
      // sequence number (which would be 1).
      newTaskScheduledEvent(99, "SomeActivity"),
    ];

    const newEvents = [newOrchestratorStartedEvent(new Date())];

    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    // The key assertion: there should be exactly ONE completion action, not two.
    // The NonDeterminismError that occurs after the generator completes should
    // override the completion status to FAILED (not produce duplicates).
    const completeActions = result.actions.filter((a) => a.hasCompleteorchestration());
    expect(completeActions.length).toEqual(1);

    const completeAction = completeActions[0].getCompleteorchestration()!;
    expect(completeAction.getOrchestrationstatus()).toEqual(
      pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED,
    );
    expect(completeAction.getFailuredetails()?.getErrortype()).toEqual("NonDeterminismError");
  });

  it("should throw exception into generator when whenAll yields with a pre-failed child", async () => {
    // This tests a scenario where:
    // 1. An activity is scheduled but not awaited immediately
    // 2. A timer is awaited instead
    // 3. The activity fails while the timer is pending
    // 4. After the timer fires, the orchestrator creates whenAll([failedTask])
    // 5. The WhenAllTask is immediately failed because the child is already failed
    // 6. The generator should receive the exception, not undefined
    const myActivity = async (_: ActivityContext, input: string) => `result-${input}`;

    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      // Schedule an activity but don't yield it yet
      const activityTask = ctx.callActivity(myActivity, "test");

      // Wait on a timer instead
      yield ctx.createTimer(10);

      // By now, the activity may have already failed.
      // Creating whenAll with a pre-failed child makes it immediately failed.
      try {
        yield whenAll([activityTask]);
        return "should-not-reach-here";
      } catch (e: any) {
        // The exception from the failed activity should be thrown here
        return `caught: ${e.message}`;
      }
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(myActivity);

    // Build history:
    // 1. Orchestrator starts → schedules activity (id=1) and timer (id=2)
    // 2. Activity is scheduled (confirmed)
    // 3. Timer is created (confirmed)
    // 4. Activity fails
    // 5. Timer fires → generator resumes, creates whenAll with pre-failed task
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID, JSON.stringify("test")),
      newTaskScheduledEvent(1, activityName),
      newTimerCreatedEvent(2, new Date()),
      newTaskFailedEvent(1, new Error("Activity exploded")),
    ];

    const timerFireAt = new Date();
    const newEvents = [newTimerFiredEvent(2, timerFireAt)];

    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    // The orchestrator should have caught the exception from the WhenAll
    // and returned a message containing the error
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);

    const output = completeAction?.getResult()?.getValue();
    expect(output).toBeDefined();
    expect(JSON.parse(output!)).toContain("caught:");
    expect(JSON.parse(output!)).toContain("Activity exploded");
  });

  it("should fail orchestration when whenAll yields with pre-failed child and exception is not caught", async () => {
    const myActivity = async (_: ActivityContext, input: string) => `result-${input}`;

    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const activityTask = ctx.callActivity(myActivity, "test");
      yield ctx.createTimer(10);

      // This will throw because activityTask is already failed, but we don't catch it
      const results = yield whenAll([activityTask]);
      return results;
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(myActivity);

    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID, JSON.stringify("test")),
      newTaskScheduledEvent(1, activityName),
      newTimerCreatedEvent(2, new Date()),
      newTaskFailedEvent(1, new Error("Activity exploded")),
    ];

    const newEvents = [newTimerFiredEvent(2, new Date())];

    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, newEvents);

    // The orchestrator should fail because the exception was not caught.
    // whenAll aggregates child failures into an AggregateError (see #301), and the
    // aggregate message inlines each child message.
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    expect(completeAction?.getFailuredetails()?.getErrortype()).toEqual("AggregateError");
    expect(completeAction?.getFailuredetails()?.getErrormessage()).toContain("Activity exploded");
  });
});

describe("EventSent Handler", () => {
  it("should remove sendEvent action from pendingActions on replay when EVENTSENT event is received", async () => {
    // Orchestrator sends an event then calls an activity
    const myActivity = () => "activity-result";
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      ctx.sendEvent("target-instance", "my-event", { key: "value" });
      const result = yield ctx.callActivity(myActivity);
      return result;
    };

    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(myActivity);

    // Simulate replay: oldEvents contain the execution start, EventSent confirmation,
    // TaskScheduled confirmation, and task completion
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, "test-instance"),
      // EventSent confirms the sendEvent action (ID=1 since it's the first action)
      newEventSentEvent(1, "target-instance", "my-event", JSON.stringify({ key: "value" })),
      // TaskScheduled confirms the activity action (ID=2)
      newTaskScheduledEvent(2, activityName),
      newTaskCompletedEvent(2, JSON.stringify("activity-result")),
    ];

    const newEvents = [newOrchestratorStartedEvent()];

    const executor = new OrchestrationExecutor(registry);
    const result = await executor.execute("test-instance", oldEvents, newEvents);

    // Only the complete action should remain - sendEvent should NOT be re-sent
    expect(result.actions.length).toEqual(1);
    const action = result.actions[0];
    expect(action.hasCompleteorchestration()).toBe(true);
    expect(action.getCompleteorchestration()?.getResult()?.getValue()).toEqual(
      JSON.stringify("activity-result"),
    );
  });

  it("should throw NonDeterminismError when EVENTSENT event name does not match sendEvent action", async () => {
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      ctx.sendEvent("target-instance", "my-event", { key: "value" });
      yield ctx.createTimer(1);
    };

    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);

    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, "test-instance"),
      newEventSentEvent(1, "target-instance", "different-event", JSON.stringify({ key: "value" })),
    ];

    const executor = new OrchestrationExecutor(registry);
    const result = await executor.execute("test-instance", oldEvents, [newOrchestratorStartedEvent()]);

    const completeAction = result.actions.find((a) => a.hasCompleteorchestration());
    expect(completeAction).toBeDefined();
    expect(completeAction?.getCompleteorchestration()?.getOrchestrationstatus()).toEqual(
      pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED,
    );
    const failureDetails = completeAction?.getCompleteorchestration()?.getFailuredetails();
    expect(failureDetails?.getErrortype()).toEqual("NonDeterminismError");
    expect(failureDetails?.getErrormessage()).toContain("different-event");
    expect(failureDetails?.getErrormessage()).toContain("my-event");
  });

  it("should throw NonDeterminismError when EVENTSENT target instance does not match sendEvent action", async () => {
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      ctx.sendEvent("target-instance", "my-event", { key: "value" });
      yield ctx.createTimer(1);
    };

    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);

    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, "test-instance"),
      newEventSentEvent(1, "different-target", "my-event", JSON.stringify({ key: "value" })),
    ];

    const executor = new OrchestrationExecutor(registry);
    const result = await executor.execute("test-instance", oldEvents, [newOrchestratorStartedEvent()]);

    const completeAction = result.actions.find((a) => a.hasCompleteorchestration());
    expect(completeAction).toBeDefined();
    expect(completeAction?.getCompleteorchestration()?.getOrchestrationstatus()).toEqual(
      pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED,
    );
    const failureDetails = completeAction?.getCompleteorchestration()?.getFailuredetails();
    expect(failureDetails?.getErrortype()).toEqual("NonDeterminismError");
    expect(failureDetails?.getErrormessage()).toContain("different-target");
    expect(failureDetails?.getErrormessage()).toContain("target-instance");
  });

  it("should throw NonDeterminismError when EVENTSENT event has no matching action", async () => {
    // Orchestrator does NOT call sendEvent but gets an EVENTSENT history event
    const myActivity = () => "result";
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const result = yield ctx.callActivity(myActivity);
      return result;
    };

    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    registry.addActivity(myActivity);

    // oldEvents contain an EVENTSENT event with ID=99 that has no corresponding action
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, "test-instance"),
      newEventSentEvent(99, "target-instance", "phantom-event"),
    ];

    const newEvents = [newOrchestratorStartedEvent()];

    const executor = new OrchestrationExecutor(registry);
    const result = await executor.execute("test-instance", oldEvents, newEvents);

    // Should fail with NonDeterminismError
    const completeAction = result.actions.find((a) => a.hasCompleteorchestration());
    expect(completeAction).toBeDefined();
    expect(completeAction?.getCompleteorchestration()?.getOrchestrationstatus()).toEqual(
      pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED,
    );
    const failureDetails = completeAction?.getCompleteorchestration()?.getFailuredetails();
    expect(failureDetails?.getErrortype()).toEqual("NonDeterminismError");
    expect(failureDetails?.getErrormessage()).toMatch(/sendEvent.*ID=99/);
  });

  it("should throw when EVENTSENT event matches a non-sendEvent action type", async () => {
    // Orchestrator calls an activity (creates ScheduleTask action with ID=1)
    // but history says ID=1 is an EventSent event
    const myActivity = () => "result";
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const result = yield ctx.callActivity(myActivity);
      return result;
    };

    const registry = new Registry();
    const name = registry.addOrchestrator(orchestrator);
    registry.addActivity(myActivity);

    // EVENTSENT event with ID=1 conflicts with ScheduleTask action at ID=1
    const oldEvents = [
      newOrchestratorStartedEvent(),
      newExecutionStartedEvent(name, "test-instance"),
      newEventSentEvent(1, "target-instance", "my-event"),
    ];

    const newEvents = [newOrchestratorStartedEvent()];

    const executor = new OrchestrationExecutor(registry);
    const result = await executor.execute("test-instance", oldEvents, newEvents);

    // Should fail with NonDeterminismError (wrong action type)
    const completeAction = result.actions.find((a) => a.hasCompleteorchestration());
    expect(completeAction).toBeDefined();
    expect(completeAction?.getCompleteorchestration()?.getOrchestrationstatus()).toEqual(
      pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED,
    );
    const failureDetails = completeAction?.getCompleteorchestration()?.getFailuredetails();
    expect(failureDetails?.getErrortype()).toEqual("NonDeterminismError");
    expect(failureDetails?.getErrormessage()).toMatch(/sendEvent/);
  });

  // Regression coverage for issue #292: the classic "activity vs. timeout" race
  // where the winner cancels the loser timer (cancellable TimerTask).
  it("should complete the timer-vs-activity race when the activity wins and the loser timer is canceled", async () => {
    const hello = (_: any, name: string) => `Hello ${name}!`;

    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const timeoutTask = ctx.createTimer(new Date(ctx.currentUtcDateTime.getTime() + 24 * 60 * 60 * 1000));
      const activityTask = ctx.callActivity(hello, "Tokyo");

      const winner = yield whenAny([timeoutTask, activityTask]);

      // Identity must be preserved: whenAny returns the exact activity task instance.
      if (winner === activityTask) {
        if (!timeoutTask.isCompleted) {
          timeoutTask.cancel();
        }
        return activityTask.getResult();
      }
      return "timed out";
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(hello);

    // Turn 1: schedules the timer (action 1) and the activity (action 2), then yields on whenAny.
    const startTime = new Date(2020, 0, 1, 12, 0, 0);
    let executor = new OrchestrationExecutor(registry, testLogger);
    let result = await executor.execute(TEST_INSTANCE_ID, [], [
      newOrchestratorStartedEvent(startTime),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID),
    ]);
    expect(result.actions.length).toEqual(2);
    expect(result.actions[0].hasCreatetimer()).toBeTruthy();
    expect(result.actions[1].hasScheduletask()).toBeTruthy();

    // Turn 2: the activity completes first; the timer has NOT fired.
    const timerFireAt = new Date(startTime.getTime() + 24 * 60 * 60 * 1000);
    const oldEvents = [
      newOrchestratorStartedEvent(startTime),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID),
      newTimerCreatedEvent(1, timerFireAt),
      newTaskScheduledEvent(2, activityName, JSON.stringify("Tokyo")),
    ];
    const encodedOutput = JSON.stringify(hello(null, "Tokyo"));
    executor = new OrchestrationExecutor(registry, testLogger);
    result = await executor.execute(TEST_INSTANCE_ID, oldEvents, [newTaskCompletedEvent(2, encodedOutput)]);

    // A single CompleteOrchestration action, carrying the activity's result, and
    // no leftover CreateTimer action (the canceled timer must not be rescheduled).
    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual(encodedOutput);
    expect(result.actions.some((a) => a.hasCreatetimer())).toBe(false);
  });

  it("should complete normally when the timer wins the race (no regression to timer firing)", async () => {
    const hello = (_: any, name: string) => `Hello ${name}!`;

    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const timeoutTask = ctx.createTimer(new Date(ctx.currentUtcDateTime.getTime() + 24 * 60 * 60 * 1000));
      const activityTask = ctx.callActivity(hello, "Tokyo");

      const winner = yield whenAny([timeoutTask, activityTask]);

      if (winner === timeoutTask) {
        return "timed out";
      }
      return activityTask.getResult();
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(hello);

    const startTime = new Date(2020, 0, 1, 12, 0, 0);
    const timerFireAt = new Date(startTime.getTime() + 24 * 60 * 60 * 1000);
    const oldEvents = [
      newOrchestratorStartedEvent(startTime),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID),
      newTimerCreatedEvent(1, timerFireAt),
      newTaskScheduledEvent(2, activityName, JSON.stringify("Tokyo")),
    ];

    // The timer fires first: the orchestration should still complete via the timeout branch.
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, [newTimerFiredEvent(1, timerFireAt)]);

    const completeAction = getAndValidateSingleCompleteOrchestrationAction(result);
    expect(completeAction?.getOrchestrationstatus()).toEqual(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completeAction?.getResult()?.getValue()).toEqual(JSON.stringify("timed out"));
  });

  it("should ignore a fired event for a canceled timer (replay-safe) and keep running", async () => {
    const hello = (_: any, name: string) => `Hello ${name}!`;

    // The orchestration cancels the timer, then continues with more work. A late
    // TimerFired event for the canceled timer must be ignored (no crash, no
    // premature completion) rather than resuming the orchestrator.
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const timeoutTask = ctx.createTimer(new Date(ctx.currentUtcDateTime.getTime() + 24 * 60 * 60 * 1000));
      const activityTask = ctx.callActivity(hello, "Tokyo");

      const winner = yield whenAny([timeoutTask, activityTask]);
      if (winner === activityTask && !timeoutTask.isCompleted) {
        timeoutTask.cancel();
      }

      // Continue after canceling the timer.
      const second = yield ctx.callActivity(hello, "Seattle");
      return second;
    };

    const registry = new Registry();
    const orchestratorName = registry.addOrchestrator(orchestrator);
    const activityName = registry.addActivity(hello);

    const startTime = new Date(2020, 0, 1, 12, 0, 0);
    const timerFireAt = new Date(startTime.getTime() + 24 * 60 * 60 * 1000);
    const oldEvents = [
      newOrchestratorStartedEvent(startTime),
      newExecutionStartedEvent(orchestratorName, TEST_INSTANCE_ID),
      newTimerCreatedEvent(1, timerFireAt),
      newTaskScheduledEvent(2, activityName, JSON.stringify("Tokyo")),
    ];

    // The first activity completes AND the (canceled) timer fires in the same batch.
    const encodedOutput = JSON.stringify(hello(null, "Tokyo"));
    const executor = new OrchestrationExecutor(registry, testLogger);
    const result = await executor.execute(TEST_INSTANCE_ID, oldEvents, [
      newTaskCompletedEvent(2, encodedOutput),
      newTimerFiredEvent(1, timerFireAt),
    ]);

    // The fired canceled timer is ignored; the orchestration schedules the second
    // activity and is NOT complete.
    expect(result.actions.length).toEqual(1);
    expect(result.actions[0].hasScheduletask()).toBeTruthy();
    expect(result.actions.some((a) => a.hasCompleteorchestration())).toBe(false);
  });
});

describe("Entity call on classic (Azure Storage) backend — EVENTSENT/EVENTRAISED", () => {
  const ENTITY_INSTANCE_ID = new EntityInstanceId("counter", "my-counter").toString();

  // On the classic backend the Durable Functions gRPC shim turns a callEntity into a classic
  // send-event: the request confirmation replays as EVENTSENT and the result as EVENTRAISED
  // (name = requestId, input = a DTFx ResponseMessage JSON). These tests exercise that path.

  it("accepts EVENTSENT confirming a callEntity CALL action without throwing (removes it from pendingActions)", async () => {
    let callResult: number | undefined;
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const entityId = new EntityInstanceId("counter", "my-counter");
      const result: number = yield ctx.entities.callEntity<number>(entityId, "get");
      callResult = result;
      return result;
    };

    const registry = new Registry();
    registry.addNamedOrchestrator("TestOrchestrator", orchestrator);
    const executor = new OrchestrationExecutor(registry);

    const startEvents = [
      newOrchestratorStartedEvent(new Date()),
      newExecutionStartedEvent("TestOrchestrator", "test-instance"),
    ];

    // Phase 1: capture the entity call action and its sequence id / requestId.
    const result1 = await executor.execute("test-instance", [], startEvents);
    const callAction = result1.actions[0];
    expect(callAction.hasSendentitymessage()).toBe(true);
    expect(callAction.getSendentitymessage()!.hasEntityoperationcalled()).toBe(true);
    const seqId = callAction.getId();

    // Phase 2: replay with only the EVENTSENT confirmation (no response yet). This must NOT throw
    // a NonDeterminismError, and — since the result hasn't arrived — the call stays pending.
    const oldEvents2 = [...startEvents, newEventSentEvent(seqId, ENTITY_INSTANCE_ID, "get")];
    const newEvents2 = [newOrchestratorStartedEvent(new Date())];
    const result2 = await executor.execute("test-instance", oldEvents2, newEvents2);

    const failed = result2.actions.find(
      (a) =>
        a.hasCompleteorchestration() &&
        a.getCompleteorchestration()!.getOrchestrationstatus() ===
          pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED,
    );
    expect(failed).toBeUndefined();
    // No result delivered → orchestrator is still awaiting the entity, so it hasn't completed.
    expect(callResult).toBeUndefined();
    expect(result2.actions.find((a) => a.hasCompleteorchestration())).toBeUndefined();
    expect(result2.actions.find((a) => a.hasSendentitymessage())).toBeUndefined();
  });

  it("accepts EVENTSENT confirming a signalEntity SIGNAL action without throwing", async () => {
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const entityId = new EntityInstanceId("counter", "my-counter");
      ctx.entities.signalEntity(entityId, "add", 5);
      // Suspend on a timer so replay has to reconcile the (unconfirmed) timer and the signal.
      yield ctx.createTimer(1);
    };

    const registry = new Registry();
    registry.addNamedOrchestrator("TestOrchestrator", orchestrator);
    const executor = new OrchestrationExecutor(registry);

    const startEvents = [
      newOrchestratorStartedEvent(new Date()),
      newExecutionStartedEvent("TestOrchestrator", "test-instance"),
    ];

    const result1 = await executor.execute("test-instance", [], startEvents);
    const signalAction = result1.actions.find((a) => a.hasSendentitymessage());
    expect(signalAction).toBeDefined();
    expect(signalAction!.getSendentitymessage()!.hasEntityoperationsignaled()).toBe(true);
    const seqId = signalAction!.getId();

    // Replay with the EVENTSENT confirming the signal. Must not throw NonDeterminismError.
    const oldEvents2 = [...startEvents, newEventSentEvent(seqId, ENTITY_INSTANCE_ID, "add")];
    const newEvents2 = [newOrchestratorStartedEvent(new Date())];
    const result2 = await executor.execute("test-instance", oldEvents2, newEvents2);

    const failed = result2.actions.find(
      (a) =>
        a.hasCompleteorchestration() &&
        a.getCompleteorchestration()!.getOrchestrationstatus() ===
          pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED,
    );
    expect(result2.actions.find((a) => a.hasSendentitymessage())).toBeUndefined();
    expect(failed).toBeUndefined();
  });

  it("resolves callEntity when confirmed via EVENTSENT then result delivered via EVENTRAISED", async () => {
    let callResult: number | undefined;
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const entityId = new EntityInstanceId("counter", "my-counter");
      const result: number = yield ctx.entities.callEntity<number>(entityId, "get");
      callResult = result;
      return result;
    };

    const registry = new Registry();
    registry.addNamedOrchestrator("TestOrchestrator", orchestrator);
    const executor = new OrchestrationExecutor(registry);

    const startEvents = [
      newOrchestratorStartedEvent(new Date()),
      newExecutionStartedEvent("TestOrchestrator", "test-instance"),
    ];

    const result1 = await executor.execute("test-instance", [], startEvents);
    const callAction = result1.actions[0];
    const requestId = callAction.getSendentitymessage()!.getEntityoperationcalled()!.getRequestid();
    const seqId = callAction.getId();

    // Classic backend: EVENTSENT confirms the send, then EVENTRAISED (name = requestId) delivers
    // the DTFx ResponseMessage wrapper. The result value is double-encoded (42 -> "42").
    const oldEvents2 = [...startEvents];
    const newEvents2 = [
      newOrchestratorStartedEvent(new Date()),
      newEventSentEvent(seqId, ENTITY_INSTANCE_ID, "get"),
      newEventRaisedEvent(requestId, JSON.stringify({ result: "42" })),
    ];
    const result2 = await executor.execute("test-instance", oldEvents2, newEvents2);

    expect(callResult).toBe(42);
    const completeAction = result2.actions.find((a) => a.hasCompleteorchestration());
    expect(completeAction).toBeDefined();
    expect(completeAction!.getCompleteorchestration()!.getOrchestrationstatus()).toEqual(
      pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED,
    );
    expect(completeAction!.getCompleteorchestration()!.getResult()?.getValue()).toEqual(JSON.stringify(42));
  });

  it("rejects callEntity with EntityOperationFailedException when EVENTRAISED carries a failureDetails ResponseMessage", async () => {
    let caughtError: Error | undefined;
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const entityId = new EntityInstanceId("counter", "my-counter");
      try {
        yield ctx.entities.callEntity<number>(entityId, "get");
      } catch (e) {
        caughtError = e as Error;
      }
      return "handled";
    };

    const registry = new Registry();
    registry.addNamedOrchestrator("TestOrchestrator", orchestrator);
    const executor = new OrchestrationExecutor(registry);

    const startEvents = [
      newOrchestratorStartedEvent(new Date()),
      newExecutionStartedEvent("TestOrchestrator", "test-instance"),
    ];

    const result1 = await executor.execute("test-instance", [], startEvents);
    const callAction = result1.actions[0];
    const requestId = callAction.getSendentitymessage()!.getEntityoperationcalled()!.getRequestid();
    const seqId = callAction.getId();

    // Failure ResponseMessage: "result" is present (null) alongside structured failureDetails,
    // including a StackTrace (the classic backend uses DurableTask.Core native entities over gRPC,
    // whose FailureDetails carries a real stack trace).
    const responseJson = JSON.stringify({
      result: null,
      failureDetails: {
        ErrorType: "InvalidOperationException",
        ErrorMessage: "boom",
        StackTrace: "   at Counter.Get() in Counter.cs:line 42",
      },
    });
    const oldEvents2 = [...startEvents];
    const newEvents2 = [
      newOrchestratorStartedEvent(new Date()),
      newEventSentEvent(seqId, ENTITY_INSTANCE_ID, "get"),
      newEventRaisedEvent(requestId, responseJson),
    ];
    await executor.execute("test-instance", oldEvents2, newEvents2);

    expect(caughtError).toBeInstanceOf(EntityOperationFailedException);
    const entityError = caughtError as EntityOperationFailedException;
    expect(entityError.operationName).toBe("get");
    expect(entityError.entityId.name).toBe("counter");
    expect(entityError.entityId.key).toBe("my-counter");
    expect(entityError.failureDetails.errorType).toBe("InvalidOperationException");
    expect(entityError.failureDetails.errorMessage).toBe("boom");
    expect(entityError.failureDetails.stackTrace).toBe("   at Counter.Get() in Counter.cs:line 42");
  });

  it("rejects callEntity with EntityOperationFailedException when EVENTRAISED carries an exceptionType-only ResponseMessage", async () => {
    let caughtError: Error | undefined;
    const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
      const entityId = new EntityInstanceId("counter", "my-counter");
      try {
        yield ctx.entities.callEntity<number>(entityId, "get");
      } catch (e) {
        caughtError = e as Error;
      }
      return "handled";
    };

    const registry = new Registry();
    registry.addNamedOrchestrator("TestOrchestrator", orchestrator);
    const executor = new OrchestrationExecutor(registry);

    const startEvents = [
      newOrchestratorStartedEvent(new Date()),
      newExecutionStartedEvent("TestOrchestrator", "test-instance"),
    ];

    const result1 = await executor.execute("test-instance", [], startEvents);
    const callAction = result1.actions[0];
    const requestId = callAction.getSendentitymessage()!.getEntityoperationcalled()!.getRequestid();
    const seqId = callAction.getId();

    // WebJobs-variant failure: "exceptionType" present (carries the error message), no failureDetails.
    const responseJson = JSON.stringify({ result: "serialized-exception", exceptionType: "Something failed" });
    const oldEvents2 = [...startEvents];
    const newEvents2 = [
      newOrchestratorStartedEvent(new Date()),
      newEventSentEvent(seqId, ENTITY_INSTANCE_ID, "get"),
      newEventRaisedEvent(requestId, responseJson),
    ];
    await executor.execute("test-instance", oldEvents2, newEvents2);

    expect(caughtError).toBeInstanceOf(EntityOperationFailedException);
    const entityError = caughtError as EntityOperationFailedException;
    expect(entityError.failureDetails.errorType).toBe("unknown");
    expect(entityError.failureDetails.errorMessage).toBe("Something failed");
    // WebJobs-variant path carries no structured failureDetails, so there is no stack trace.
    expect(entityError.failureDetails.stackTrace).toBeUndefined();
  });
});

function getAndValidateSingleCompleteOrchestrationAction(
  result: OrchestrationExecutionResult,
): CompleteOrchestrationAction | undefined {
  expect(result.actions.length).toEqual(1);
  const action = result.actions[0];
  expect(action?.constructor?.name).toEqual(CompleteOrchestrationAction.name);

  const resCompleteOrchestration = action.getCompleteorchestration();
  expect(resCompleteOrchestration).not.toBeNull();
  return resCompleteOrchestration;
}
