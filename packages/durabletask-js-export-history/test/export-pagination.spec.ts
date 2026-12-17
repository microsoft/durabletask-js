// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { OrchestrationStatus, Task, TaskHubGrpcClient } from "@microsoft/durabletask-js";
import { RuntimeOrchestrationContext } from "../../durabletask-js/src/worker/runtime-orchestration-context";
import { ExportHistoryClient } from "../src/client/export-history-client";
import { EXPORT_INSTANCE_HISTORY_ACTIVITY_NAME, LIST_TERMINAL_INSTANCES_ACTIVITY_NAME } from "../src/constants";
import { ExportJobRunRequest } from "../src/entity/export-job";
import { createExportFormat, ExportJobState, ExportJobStatus, ExportMode } from "../src/models";
import { exportJobOrchestrator } from "../src/orchestrators/export-job-orchestrator";

const from = new Date("2025-01-01T10:00:00.000Z");
const pollTime = new Date("2025-01-01T11:00:00.123Z");
const later = new Date("2025-01-01T12:00:00.000Z");
const input: ExportJobRunRequest = {
  jobEntityId: "@exportjob@test",
  processedCycles: 0,
  useCompletionTimeWindows: true,
};
const filter = { completedTimeFrom: from, runtimeStatus: [OrchestrationStatus.FAILED] };
const job = {
  status: ExportJobStatus.Active,
  config: {
    mode: ExportMode.Continuous,
    filter,
    destination: { container: "exports" },
    format: createExportFormat(),
    maxInstancesPerBatch: 7,
    maxParallelExports: 2,
  },
  scannedInstances: 0,
  exportedInstances: 0,
} satisfies ExportJobState;
const batch = {
  ...job,
  config: { ...job.config, mode: ExportMode.Batch, filter: { ...filter, completedTimeTo: pollTime } },
};

// Drive the real generator up to its first list or timer. Entity results pass through JSON in the worker.
async function start(state: ExportJobState = job, request: ExportJobRunRequest = input, now = pollTime) {
  const ctx = new RuntimeOrchestrationContext("ExportJob-test");
  ctx._currentUtcDatetime = now;
  const entity = jest.spyOn(ctx.entities, "callEntity");
  const activity = jest.spyOn(ctx, "callActivity");
  const timer = jest.spyOn(ctx, "createTimer");
  const continueAsNew = jest.spyOn(ctx, "continueAsNew");
  const run: AsyncGenerator<Task<unknown>, null, unknown> = exportJobOrchestrator(ctx, request);
  await run.next();
  await run.next(JSON.parse(JSON.stringify(state)));
  await run.next(JSON.parse(JSON.stringify(state)));

  async function exportOne(lastInstanceKey?: string) {
    await run.next({ instanceIds: ["instance"], nextCheckpoint: { lastInstanceKey } });
    expect(activity).toHaveBeenLastCalledWith(
      EXPORT_INSTANCE_HISTORY_ACTIVITY_NAME,
      expect.objectContaining({
        instanceId: "instance",
      }),
    );
    await run.next([{ instanceId: "instance", success: true }]);
  }

  return { ctx, run, entity, activity, timer, continueAsNew, exportOne };
}

describe("export history pagination", () => {
  it.each([undefined, ""])("advances and idles after a populated final page with key %p", async (key) => {
    const { ctx, run, entity, activity, timer, exportOne } = await start({
      ...job,
      checkpoint: { lastInstanceKey: "legacy-key" },
    });
    expect(activity.mock.calls[0][0]).toBe(LIST_TERMINAL_INSTANCES_ACTIVITY_NAME);
    expect(activity.mock.calls[0][1]).toEqual({
      ...filter,
      completedTimeTo: pollTime,
      maxInstancesPerBatch: 7,
    });

    ctx._currentUtcDatetime = later;
    await exportOne(key);
    const checkpoint = { completedTimeFrom: pollTime };
    expect(entity).toHaveBeenLastCalledWith(expect.anything(), "commitCheckpoint", {
      scannedInstances: 1,
      exportedInstances: 1,
      checkpoint,
    });
    expect(timer).not.toHaveBeenCalled();
    await run.next();
    const nextPoll = new Date(later.getTime() + 60_000);
    expect(timer).toHaveBeenCalledWith(nextPoll);

    ctx._currentUtcDatetime = nextPoll;
    await run.next();
    await run.next(JSON.parse(JSON.stringify({ ...job, checkpoint })));
    expect(activity.mock.lastCall?.[0]).toBe(LIST_TERMINAL_INSTANCES_ACTIVITY_NAME);
    expect(activity.mock.lastCall?.[1]).toEqual({
      ...filter,
      completedTimeFrom: pollTime,
      completedTimeTo: nextPoll,
      maxInstancesPerBatch: 7,
    });
  });

  it.each([0, 1])("resumes the same window across continue-as-new after a page of %i", async (count) => {
    const { run, entity, timer, continueAsNew, exportOne } = await start(job, { ...input, processedCycles: 4 });
    if (count === 0) {
      await run.next({ instanceIds: [], nextCheckpoint: { lastInstanceKey: "next" } });
    } else {
      await exportOne("next");
    }
    const checkpoint = { completedTimeFrom: from, completedTimeTo: pollTime, lastInstanceKey: "next" };
    expect(entity).toHaveBeenLastCalledWith(expect.anything(), "commitCheckpoint", {
      scannedInstances: count,
      exportedInstances: count,
      checkpoint,
    });
    expect((await run.next()).done).toBe(true);
    expect(timer).not.toHaveBeenCalled();
    expect(continueAsNew).toHaveBeenCalledWith(expect.objectContaining(input), false);

    const resumed = await start({ ...job, checkpoint }, continueAsNew.mock.calls[0][0], later);
    expect(resumed.activity.mock.calls[0][0]).toBe(LIST_TERMINAL_INSTANCES_ACTIVITY_NAME);
    expect(resumed.activity.mock.calls[0][1]).toEqual({
      ...filter,
      ...checkpoint,
      maxInstancesPerBatch: 7,
    });
  });

  it.each([undefined, "", "previous"])("closes an empty window without cursor progress (%p)", async (key) => {
    const checkpoint = { completedTimeFrom: from, completedTimeTo: pollTime, lastInstanceKey: "previous" };
    const { run, entity, timer } = await start({ ...job, checkpoint }, input, later);
    await run.next({ instanceIds: [], nextCheckpoint: { lastInstanceKey: key } });
    expect(entity).toHaveBeenLastCalledWith(expect.anything(), "commitCheckpoint", {
      scannedInstances: 0,
      exportedInstances: 0,
      checkpoint: { completedTimeFrom: pollTime },
    });
    await run.next();
    expect(timer).toHaveBeenCalledWith(new Date(later.getTime() + 60_000));
  });

  it("waits without listing or moving a future lower bound", async () => {
    const { activity, entity, timer } = await start({
      ...job,
      config: { ...job.config, filter: { completedTimeFrom: later } },
    });
    expect(activity).not.toHaveBeenCalled();
    expect(entity).toHaveBeenCalledTimes(2);
    expect(timer).toHaveBeenCalledWith(new Date(pollTime.getTime() + 60_000));
  });

  it.each([undefined, ""])("completes a batch on a populated last page with key %p", async (key) => {
    const { run, entity, activity, timer, exportOne } = await start(
      { ...batch, checkpoint: { lastInstanceKey: "cursor" } },
      input,
      later,
    );
    expect(activity.mock.calls[0][0]).toBe(LIST_TERMINAL_INSTANCES_ACTIVITY_NAME);
    expect(activity.mock.calls[0][1]).toEqual({
      ...JSON.parse(JSON.stringify(batch.config.filter)),
      lastInstanceKey: "cursor",
      maxInstancesPerBatch: 7,
    });
    await exportOne(key);
    await run.next();
    expect(entity).toHaveBeenLastCalledWith(expect.anything(), "markAsCompleted");
    expect((await run.next()).done).toBe(true);
    expect(timer).not.toHaveBeenCalled();
  });

  it("follows an empty batch page only when the key advances", async () => {
    const { run, entity, activity, timer } = await start(batch);
    const checkpoint = { lastInstanceKey: "next" };
    const page = { instanceIds: [], nextCheckpoint: checkpoint };
    await run.next(page);
    expect(entity).toHaveBeenLastCalledWith(expect.anything(), "commitCheckpoint", {
      scannedInstances: 0,
      exportedInstances: 0,
      checkpoint,
    });
    await run.next();
    await run.next(JSON.parse(JSON.stringify({ ...batch, checkpoint })));
    expect(activity.mock.lastCall?.[0]).toBe(LIST_TERMINAL_INSTANCES_ACTIVITY_NAME);
    expect(activity.mock.lastCall?.[1]).toEqual({
      ...JSON.parse(JSON.stringify(batch.config.filter)),
      ...checkpoint,
      maxInstancesPerBatch: 7,
    });
    await run.next(page);
    expect(entity).toHaveBeenLastCalledWith(expect.anything(), "markAsCompleted");
    expect(timer).not.toHaveBeenCalled();
  });

  it.each([job, batch])("preserves legacy $config.mode actions until continue-as-new", async (state) => {
    const legacy = { jobEntityId: input.jobEntityId, processedCycles: 4 };
    const { run, activity, timer, continueAsNew, exportOne } = await start(
      { ...state, checkpoint: { lastInstanceKey: "old" } },
      legacy,
    );
    expect(activity.mock.calls[0][0]).toBe(LIST_TERMINAL_INSTANCES_ACTIVITY_NAME);
    expect(activity.mock.calls[0][1]).toEqual({
      ...JSON.parse(JSON.stringify(state.config.filter)),
      lastInstanceKey: "old",
      maxInstancesPerBatch: 7,
    });
    await exportOne("");
    expect((await run.next()).done).toBe(true);
    expect(timer).not.toHaveBeenCalled();
    expect(continueAsNew).toHaveBeenCalledWith(expect.objectContaining(input), false);
  });

  it("returns persisted checkpoint bounds as dates in job descriptions", async () => {
    const checkpoint = { completedTimeFrom: from, completedTimeTo: pollTime, lastInstanceKey: "next" };
    const grpc: Pick<TaskHubGrpcClient, "getEntity"> = {
      getEntity: jest.fn().mockResolvedValue({ state: JSON.parse(JSON.stringify({ ...job, checkpoint })) }),
    };
    const client = new ExportHistoryClient(grpc as TaskHubGrpcClient, {
      connectionString: "UseDevelopmentStorage=true",
      containerName: "exports",
    });
    expect((await client.getJob("test")).checkpoint).toEqual(checkpoint);
  });
});
