// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { BlobServiceClient } from "@azure/storage-blob";
import {
  ActivityContext,
  EntityInstanceId,
  HistoryEventType,
  InMemoryOrchestrationBackend,
  OrchestrationState,
  OrchestrationStatus,
  TaskHubGrpcClient,
  TestOrchestrationClient,
  TestOrchestrationWorker,
} from "@microsoft/durabletask-js";
import {
  createExportFormat,
  createExportInstanceHistoryActivity,
  createExportJobCreationOptions,
  EXPORT_INSTANCE_HISTORY_ACTIVITY_NAME,
  EXPORT_JOB_ENTITY_NAME,
  EXPORT_JOB_ORCHESTRATOR_NAME,
  ExportFormatKind,
  ExportJob,
  exportJobOrchestrator,
  ExportJobState,
  ExportJobStatus,
  ExportRequest,
  ExportResult,
  getOrchestratorInstanceId,
  InstancePage,
  LIST_TERMINAL_INSTANCES_ACTIVITY_NAME,
  ListTerminalInstancesRequest,
} from "../src";

const now = new Date("2025-01-01T00:00:00.123Z");

describe("Export job recovery", () => {
  const entityId = new EntityInstanceId(EXPORT_JOB_ENTITY_NAME, "job");
  const instanceId = getOrchestratorInstanceId(entityId.key);
  const list = jest.fn<InstancePage, [ListTerminalInstancesRequest]>();
  const exportOne = jest.fn<ExportResult, [string]>();
  let backend: InMemoryOrchestrationBackend;
  let client: TestOrchestrationClient;
  let worker: TestOrchestrationWorker;

  class LegacyJob extends ExportJob {
    override startExport() {
      this.context!.scheduleNewOrchestration(
        EXPORT_JOB_ORCHESTRATOR_NAME,
        { jobEntityId: entityId.toString(), processedCycles: 0 },
        { instanceId },
      );
    }
  }

  beforeEach(() => {
    // Only the worker's idle loop uses setImmediate. All durable timers run on the fake clock.
    jest.useFakeTimers({ now, doNotFake: ["setImmediate"] });
    backend = new InMemoryOrchestrationBackend();
    client = new TestOrchestrationClient(backend);
    worker = new TestOrchestrationWorker(backend);
    list.mockReset();
    exportOne.mockReset().mockImplementation((instanceId) => ({ instanceId, success: true }));
    worker.addNamedOrchestrator(EXPORT_JOB_ORCHESTRATOR_NAME, exportJobOrchestrator);
    worker.addNamedActivity(LIST_TERMINAL_INSTANCES_ACTIVITY_NAME, (_, input) => list(input));
    worker.addNamedActivity(EXPORT_INSTANCE_HISTORY_ACTIVITY_NAME, (_, input: ExportRequest) =>
      exportOne(input.instanceId),
    );
  });

  afterEach(async () => {
    await worker.stop();
    backend.reset();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  async function advance(ms: number) {
    jest.advanceTimersByTime(ms);
    await new Promise<void>((resolve) => setImmediate(resolve));
    return (await client.getEntity<ExportJobState>(entityId))?.state;
  }

  async function start(Job = ExportJob) {
    worker.addNamedEntity(EXPORT_JOB_ENTITY_NAME, () => new Job());
    await worker.start();
    await client.signalEntity(
      entityId,
      "create",
      createExportJobCreationOptions({
        jobId: entityId.key,
        completedTimeFrom: new Date("2024-01-01"),
        completedTimeTo: new Date("2024-12-01"),
        destination: { container: "exports" },
        maxParallelExports: 2,
      }),
    );
    return advance(0);
  }

  it("retries the same list request after a durable delay without replaying a committed page", async () => {
    const complete = jest.spyOn(backend, "completeOrchestration");
    list
      .mockReturnValueOnce({ instanceIds: ["first"], nextCheckpoint: { lastInstanceKey: "cursor" } })
      .mockImplementationOnce(() => {
        throw new Error("unavailable");
      })
      .mockReturnValue({ instanceIds: ["second"], nextCheckpoint: {} });

    expect(await start()).toMatchObject({
      status: ExportJobStatus.Active,
      scannedInstances: 1,
      exportedInstances: 1,
      checkpoint: { lastInstanceKey: "cursor" },
    });
    const fireAt = complete.mock.calls
      .flatMap((call) => call[2])
      .find((action) => action.hasCreatetimer())
      ?.getCreatetimer()
      ?.getFireat();
    expect(fireAt?.getSeconds()).toBe(Math.floor(now.getTime() / 1000) + 15);
    expect(fireAt?.getNanos()).toBe(123_000_000);
    await advance(14_999);
    expect(list).toHaveBeenCalledTimes(2);
    expect(await advance(1)).toMatchObject({
      status: ExportJobStatus.Completed,
      scannedInstances: 2,
      exportedInstances: 2,
    });
    expect(list.mock.calls[2]).toEqual(list.mock.calls[1]);
    expect(exportOne.mock.calls).toEqual([["first"], ["second"]]);
  });

  it("fails the job after three unsuccessful list attempts without committing a checkpoint", async () => {
    list.mockImplementation(() => {
      throw new Error("list failed");
    });

    await start();
    await advance(15_000);
    expect(list).toHaveBeenCalledTimes(2);
    const state = await advance(30_000);
    expect(list).toHaveBeenCalledTimes(3);
    expect(state).toMatchObject({
      status: ExportJobStatus.Failed,
      lastError: expect.stringContaining("list failed"),
      scannedInstances: 0,
      exportedInstances: 0,
    });
    expect(state?.lastCheckpointTime).toBeUndefined();
    expect((await client.getOrchestrationState(instanceId))?.runtimeStatus).toBe(OrchestrationStatus.FAILED);
    expect(exportOne).not.toHaveBeenCalled();
  });

  it("retries only failed exports across parallel groups and counts each uploaded instance once", async () => {
    list.mockReturnValue({ instanceIds: ["ok", "busy", "missing", "threw"], nextCheckpoint: {} });
    exportOne
      .mockReturnValueOnce({ instanceId: "ok", success: true })
      .mockReturnValueOnce({ instanceId: "busy", success: false, error: "busy" })
      .mockReturnValueOnce({ instanceId: "missing", success: true, skipped: true })
      .mockImplementationOnce(() => {
        throw new Error("worker failure");
      });

    expect(await start()).toMatchObject({ status: ExportJobStatus.Active, scannedInstances: 0, exportedInstances: 0 });
    expect(await advance(60_000)).toMatchObject({
      status: ExportJobStatus.Completed,
      scannedInstances: 4,
      exportedInstances: 3,
    });
    expect(exportOne.mock.calls).toEqual([["ok"], ["busy"], ["missing"], ["threw"], ["busy"], ["threw"]]);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("reports only the remaining failure and keeps the previous cursor after exhaustion", async () => {
    list
      .mockReturnValueOnce({ instanceIds: ["first"], nextCheckpoint: { lastInstanceKey: "previous" } })
      .mockReturnValue({ instanceIds: ["recovered", "failed"], nextCheckpoint: { lastInstanceKey: "next" } });
    exportOne
      .mockReturnValueOnce({ instanceId: "first", success: true })
      .mockReturnValueOnce({ instanceId: "recovered", success: false, error: "transient" })
      .mockReturnValueOnce({ instanceId: "failed", success: false, error: "busy" })
      .mockReturnValueOnce({ instanceId: "recovered", success: true })
      .mockReturnValue({ instanceId: "failed", success: false, error: "upload failed" });

    await start();
    await advance(60_000);
    const state = await advance(120_000);
    expect(state).toMatchObject({
      status: ExportJobStatus.Failed,
      checkpoint: { lastInstanceKey: "previous" },
      scannedInstances: 3,
      exportedInstances: 2,
      lastError: expect.stringContaining("upload failed"),
    });
    expect(state?.lastError).not.toContain("recovered");
    expect(exportOne.mock.calls).toEqual([["first"], ["recovered"], ["failed"], ["recovered"], ["failed"], ["failed"]]);
  });

  it("replays unmarked input with whole-batch retries and no list retry", async () => {
    list
      .mockReturnValueOnce({ instanceIds: ["ok", "retry"], nextCheckpoint: { lastInstanceKey: "cursor" } })
      .mockImplementation(() => {
        throw new Error("legacy list failure");
      });
    exportOne
      .mockReturnValueOnce({ instanceId: "ok", success: true })
      .mockReturnValueOnce({ instanceId: "retry", success: false, error: "busy" });

    await start(LegacyJob);
    expect(await advance(60_000)).toMatchObject({
      status: ExportJobStatus.Failed,
      exportedInstances: 2,
      lastError: expect.stringContaining("legacy list failure"),
    });
    expect(exportOne.mock.calls).toEqual([["ok"], ["retry"], ["ok"], ["retry"]]);
  });

  it("enables recovery when an unmarked job continues as new", async () => {
    for (let i = 1; i <= 5; i++) {
      list.mockReturnValueOnce({ instanceIds: [`id-${i}`], nextCheckpoint: { lastInstanceKey: `cursor-${i}` } });
    }
    list
      .mockImplementationOnce(() => {
        throw new Error("unavailable");
      })
      .mockReturnValue({ instanceIds: [], nextCheckpoint: {} });

    expect(await start(LegacyJob)).toMatchObject({ status: ExportJobStatus.Active, exportedInstances: 5 });
    expect(await advance(15_000)).toMatchObject({ status: ExportJobStatus.Completed, exportedInstances: 5 });
    expect(list).toHaveBeenCalledTimes(7);
  });
});

describe("Missing instances during history export", () => {
  const request = {
    instanceId: "id",
    destination: { container: "exports" },
    format: createExportFormat(ExportFormatKind.Json),
  };
  const context = new ActivityContext("job", 1);
  const metadata = new OrchestrationState("id", "workflow", OrchestrationStatus.COMPLETED, now, now);
  const client: Pick<TaskHubGrpcClient, "getOrchestrationState" | "getOrchestrationHistory"> = {
    getOrchestrationState: jest.fn(),
    getOrchestrationHistory: jest.fn(),
  };
  const { getOrchestrationState, getOrchestrationHistory } = jest.mocked(client);
  const activity = createExportInstanceHistoryActivity(client as TaskHubGrpcClient, {
    containerName: "exports",
    connectionString: "unused",
  });

  beforeEach(() => {
    getOrchestrationState.mockReset().mockResolvedValue(metadata);
    getOrchestrationHistory
      .mockReset()
      .mockResolvedValue([{ type: HistoryEventType.ExecutionStarted, timestamp: now, eventId: 0, name: "workflow" }]);
    jest.spyOn(BlobServiceClient, "fromConnectionString").mockImplementation(() => {
      throw Object.assign(new Error("storage failure"), { code: 5 });
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it("skips a missing instance without reading history or opening blob storage", async () => {
    getOrchestrationState.mockResolvedValue(undefined);
    await expect(activity(context, request)).resolves.toEqual({ instanceId: "id", success: true, skipped: true });
    expect(getOrchestrationHistory).not.toHaveBeenCalled();
    expect(BlobServiceClient.fromConnectionString).not.toHaveBeenCalled();
  });

  it("treats gRPC NOT_FOUND from the instance lookup as a skip, not from storage", async () => {
    getOrchestrationState.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: 5 }));
    await expect(activity(context, request)).resolves.toEqual({ instanceId: "id", success: true, skipped: true });
    await expect(activity(context, request)).resolves.toEqual({
      instanceId: "id",
      success: false,
      error: "storage failure",
    });
  });

  it("confirms a purge between the state and history reads rather than uploading an empty blob", async () => {
    getOrchestrationHistory.mockResolvedValue([]);
    getOrchestrationState.mockResolvedValueOnce(metadata).mockResolvedValueOnce(undefined);
    await expect(activity(context, request)).resolves.toEqual({ instanceId: "id", success: true, skipped: true });
    await expect(activity(context, request)).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("no history"),
    });
    expect(BlobServiceClient.fromConnectionString).not.toHaveBeenCalled();
  });

  it("does not mistake a lookup error containing 'not found' for a purged instance", async () => {
    getOrchestrationState.mockRejectedValue(new Error("credential not found"));
    await expect(activity(context, request)).resolves.toEqual({
      instanceId: "id",
      success: false,
      error: "credential not found",
    });
  });

  it("keeps a payload error raised during history retrieval as a failure", async () => {
    getOrchestrationHistory.mockRejectedValue(Object.assign(new Error("missing payload"), { code: 5 }));
    await expect(activity(context, request)).resolves.toEqual({
      instanceId: "id",
      success: false,
      error: "missing payload",
    });
  });
});
