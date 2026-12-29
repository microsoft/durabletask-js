// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { NoOpLogger, OrchestrationStatus } from "@microsoft/durabletask-js";
import * as pb from "../../durabletask-js/src/proto/orchestrator_service_pb";
import * as ph from "../../durabletask-js/src/utils/pb-helper.util";
import { OrchestrationExecutor } from "../../durabletask-js/src/worker/orchestration-executor";
import { Registry } from "../../durabletask-js/src/worker/registry";
import { RuntimeOrchestrationContext } from "../../durabletask-js/src/worker/runtime-orchestration-context";
import {
  EXPORT_INSTANCE_HISTORY_ACTIVITY_NAME,
  EXPORT_JOB_ORCHESTRATOR_NAME,
  LIST_TERMINAL_INSTANCES_ACTIVITY_NAME,
} from "../src/constants";
import {
  CommitCheckpointRequest,
  createExportFormat,
  ExportJobState,
  ExportJobStatus,
  ExportMode,
} from "../src/models";
import { exportJobOrchestrator } from "../src/orchestrators/export-job-orchestrator";

const instanceId = "ExportJob-test";
const jobEntityId = "@exportjob@test";
const start = new Date("2025-01-01T11:00:00.123Z");
const filter = { completedTimeFrom: new Date("2025-01-01T10:00:00Z"), runtimeStatus: [OrchestrationStatus.COMPLETED] };
const destination = { container: "exports" };
const format = createExportFormat();

// Build the history from the recorded schedule, not from the actions returned by the code under test.
function generation(encodedInput: string, now: Date) {
  const registry = new Registry();
  registry.addNamedOrchestrator(EXPORT_JOB_ORCHESTRATOR_NAME, exportJobOrchestrator);
  const history: pb.HistoryEvent[] = [];
  const clock = new RuntimeOrchestrationContext(instanceId);
  clock._currentUtcDatetime = now;
  let event = ph.newExecutionStartedEvent(EXPORT_JOB_ORCHESTRATOR_NAME, instanceId, encodedInput);
  let id = 0;

  async function next() {
    const events = [ph.newOrchestratorStartedEvent(clock.currentUtcDateTime), event];
    const executor = new OrchestrationExecutor(registry, new NoOpLogger());
    const { actions } = await executor.execute(instanceId, history, events);
    expect(actions).toHaveLength(1);
    expect(actions[0].getCompleteorchestration()?.getFailuredetails()).toBeUndefined();
    id++;
    expect(actions[0].getId()).toBe(id);
    history.push(...events);
    return actions[0];
  }

  async function entity(
    operation: "get" | "commitCheckpoint",
    state?: ExportJobState,
    input?: CommitCheckpointRequest,
  ) {
    const action = await next();
    const requestId = clock.newGuid();
    const recorded = ph.newSendEntityMessageCallAction(
      id,
      jobEntityId,
      operation,
      requestId,
      instanceId,
      undefined,
      JSON.stringify(input),
    );
    expect(action.toObject()).toEqual(recorded.toObject());
    history.push(
      new pb.HistoryEvent()
        .setEventid(id)
        .setEntityoperationcalled(recorded.getSendentitymessage()!.getEntityoperationcalled()!),
    );
    event = new pb.HistoryEvent()
      .setEventid(-1)
      .setEntityoperationcompleted(
        new pb.EntityOperationCompletedEvent()
          .setRequestid(requestId)
          .setOutput(ph.getStringValue(JSON.stringify(state))),
      );
  }

  async function activity(name: string, input: unknown, output: unknown) {
    const scheduled = (await next()).getScheduletask();
    expect(scheduled?.getName()).toBe(name);
    const encoded = JSON.stringify(input);
    expect(JSON.parse(scheduled!.getInput()!.getValue())).toEqual(JSON.parse(encoded));
    history.push(ph.newTaskScheduledEvent(id, name, encoded));
    event = ph.newTaskCompletedEvent(id, JSON.stringify(output));
  }

  async function timer(delayMs: number) {
    const fireAt = new Date(clock.currentUtcDateTime.getTime() + delayMs);
    expect((await next()).getCreatetimer()?.getFireat()?.toDate()).toEqual(fireAt);
    history.push(ph.newTimerCreatedEvent(id, fireAt));
    clock._currentUtcDatetime = fireAt;
    event = ph.newTimerFiredEvent(id, fireAt);
  }

  return { entity, activity, timer, next };
}

describe("legacy continuous export replay", () => {
  it.each([
    { ending: "a populated final page", lastKey: "", retryDelays: [] },
    { ending: "an empty poll", lastKey: undefined, retryDelays: [] },
    { ending: "two export retry timers", lastKey: "5", retryDelays: [60_000, 120_000] },
  ])("replays $ending through continue-as-new", async ({ lastKey, retryDelays }) => {
    const state: ExportJobState = {
      status: ExportJobStatus.Active,
      config: {
        mode: ExportMode.Continuous,
        filter,
        destination,
        format,
        maxInstancesPerBatch: 1,
        maxParallelExports: 1,
      },
      scannedInstances: 0,
      exportedInstances: 0,
    };
    const legacy = generation(JSON.stringify({ jobEntityId, processedCycles: 0 }), start);
    await legacy.entity("get", state);

    async function page(instanceId: string, lastInstanceKey: string, delays: number[] = []) {
      const checkpoint = { lastInstanceKey };
      await legacy.entity("get", state);
      await legacy.activity(
        LIST_TERMINAL_INSTANCES_ACTIVITY_NAME,
        { ...filter, maxInstancesPerBatch: 1, ...state.checkpoint },
        { instanceIds: [instanceId], nextCheckpoint: checkpoint },
      );
      const request = { instanceId, destination, format };
      for (const delay of delays) {
        await legacy.activity(EXPORT_INSTANCE_HISTORY_ACTIVITY_NAME, request, { instanceId, success: false });
        await legacy.timer(delay);
      }
      await legacy.activity(EXPORT_INSTANCE_HISTORY_ACTIVITY_NAME, request, { instanceId, success: true });
      await legacy.entity("commitCheckpoint", undefined, { scannedInstances: 1, exportedInstances: 1, checkpoint });
      state.checkpoint = checkpoint;
      state.scannedInstances++;
      state.exportedInstances++;
    }

    for (const key of ["1", "2", "3", "4"]) {
      await page(`instance-${key}`, key);
    }
    if (lastKey === undefined) {
      await legacy.entity("get", state);
      await legacy.activity(
        LIST_TERMINAL_INSTANCES_ACTIVITY_NAME,
        { ...filter, maxInstancesPerBatch: 1, lastInstanceKey: "4" },
        { instanceIds: [], nextCheckpoint: {} },
      );
      await legacy.timer(60_000);
    } else {
      await page("instance-5", lastKey, retryDelays);
    }

    const continued = (await legacy.next()).getCompleteorchestration();
    expect(continued?.getOrchestrationstatus()).toBe(pb.OrchestrationStatus.ORCHESTRATION_STATUS_CONTINUED_AS_NEW);
    const encodedInput = continued!.getResult()!.getValue();
    expect(JSON.parse(encodedInput)).toMatchObject({ jobEntityId, processedCycles: 0, useCompletionTimeWindows: true });

    const cutoff = new Date("2025-01-01T11:05:00.123Z");
    const resumed = generation(encodedInput, cutoff);
    await resumed.entity("get", state);
    await resumed.entity("get", state);
    await resumed.activity(
      LIST_TERMINAL_INSTANCES_ACTIVITY_NAME,
      { ...filter, completedTimeTo: cutoff, maxInstancesPerBatch: 1 },
      { instanceIds: [], nextCheckpoint: {} },
    );
    await resumed.entity("commitCheckpoint", undefined, {
      scannedInstances: 0,
      exportedInstances: 0,
      checkpoint: { completedTimeFrom: cutoff },
    });
    await resumed.timer(60_000);
  });
});
