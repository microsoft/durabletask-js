// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { BlobServiceClient } from "@azure/storage-blob";
import {
  ActivityContext,
  EntityInstanceId,
  HistoryEventType,
  OrchestrationState,
  OrchestrationStatus,
} from "@microsoft/durabletask-js";
import {
  createExportFormat,
  createExportInstanceHistoryActivity,
  createExportJobCreationOptions,
  ExportHistoryClient,
  ExportJob,
  ExportJobClientValidationError,
  ExportMode,
} from "../src";

const { TaskHubGrpcClient: MockClient } =
  jest.createMockFromModule<typeof import("@microsoft/durabletask-js")>("@microsoft/durabletask-js");
const mockGetBlockBlobClient = jest.fn(() => ({ uploadData: jest.fn() }));
jest.mock("@azure/storage-blob", () => ({
  BlobServiceClient: {
    fromConnectionString: jest.fn(() => ({
      getContainerClient: () => ({ createIfNotExists: jest.fn(), getBlockBlobClient: mockGetBlockBlobClient }),
    })),
  },
}));

describe("Export destination names", () => {
  const storage = { connectionString: "unused", containerName: "exports" };
  const job = { jobId: "daily.v2", mode: ExportMode.Continuous, completedTimeFrom: new Date(0) };
  const completed = new OrchestrationState(
    "instance",
    "example",
    OrchestrationStatus.COMPLETED,
    new Date(0),
    new Date(0),
  );

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([".", "..", "daily/./v2", "daily/../"])("rejects %s in job IDs and explicit prefixes", (name) => {
    expect(() => createExportJobCreationOptions({ ...job, jobId: name })).toThrow(ExportJobClientValidationError);
    expect(() =>
      createExportJobCreationOptions({ ...job, destination: { container: "exports", prefix: name } }),
    ).toThrow(ExportJobClientValidationError);
  });

  it("checks both the bound and supplied job IDs before scheduling a job", async () => {
    const client = new MockClient({});
    const exportClient = new ExportHistoryClient(client, storage);
    const options = createExportJobCreationOptions(job);

    await expect(exportClient.getJobClient(".").create(options)).rejects.toMatchObject({ parameterName: "jobId" });
    await expect(exportClient.getJobClient(job.jobId).create({ ...options, jobId: ".." })).rejects.toMatchObject({
      parameterName: "jobId",
    });
    expect(client.scheduleNewOrchestration).not.toHaveBeenCalled();
  });

  it.each([
    { prefix: "daily/.", storagePrefix: "archive" },
    { prefix: undefined, storagePrefix: "../" },
  ])("checks the effective prefix before scheduling (%o)", async ({ prefix, storagePrefix }) => {
    const client = new MockClient({});
    const exportClient = new ExportHistoryClient(client, { ...storage, prefix: storagePrefix });
    const options = { ...createExportJobCreationOptions(job), destination: { container: "exports", prefix } };

    await expect(exportClient.createJob(options)).rejects.toMatchObject({ parameterName: "prefix" });
    expect(client.scheduleNewOrchestration).not.toHaveBeenCalled();
  });

  it("rejects an invalid destination sent directly to the entity before saving or starting the job", async () => {
    const operation = {
      name: "create",
      hasInput: true,
      getInput: jest.fn().mockReturnValue({
        ...createExportJobCreationOptions(job),
        destination: { container: "exports", prefix: "." },
      }),
      state: { hasState: false, getState: jest.fn(), setState: jest.fn() },
      context: {
        id: new EntityInstanceId("ExportJob", job.jobId),
        signalEntity: jest.fn(),
        scheduleNewOrchestration: jest.fn(),
      },
    };

    await expect(new ExportJob().run(operation)).rejects.toMatchObject({ parameterName: "prefix" });
    expect(operation.state.setState).not.toHaveBeenCalled();
    expect(operation.context.signalEntity).not.toHaveBeenCalled();
  });

  it("rejects an invalid activity prefix before reading history or opening storage", async () => {
    const client = jest.mocked(new MockClient({}));
    client.getOrchestrationState.mockResolvedValue(completed);
    client.getOrchestrationHistory.mockResolvedValue([]);
    const activity = createExportInstanceHistoryActivity(client, storage);
    const request = {
      instanceId: "instance",
      destination: { container: "exports", prefix: "daily/./" },
      format: createExportFormat(),
    };

    await expect(activity(new ActivityContext("job", 1), request)).rejects.toThrow(ExportJobClientValidationError);
    expect(client.getOrchestrationState).not.toHaveBeenCalled();
    expect(BlobServiceClient.fromConnectionString).not.toHaveBeenCalled();
  });

  it("preserves dotted names and uses a job prefix in preference to the storage default", async () => {
    const client = jest.mocked(new MockClient({}));
    client.scheduleNewOrchestration.mockResolvedValue("create");
    client.waitForOrchestrationCompletion.mockResolvedValue(completed);
    client.getOrchestrationState.mockResolvedValue(completed);
    client.getOrchestrationHistory.mockResolvedValue([
      { eventId: 0, timestamp: completed.createdAt, type: HistoryEventType.ExecutionStarted, name: completed.name },
    ]);
    const exportClient = new ExportHistoryClient(client, { ...storage, prefix: "." });
    const destination = { container: "exports", prefix: ".archive/v1.2/a..b/" };
    const options = createExportJobCreationOptions({ ...job, destination });

    await exportClient.createJob(options);
    expect(client.scheduleNewOrchestration).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ input: options }),
    );
    const activity = createExportInstanceHistoryActivity(client, storage);
    const result = await activity(new ActivityContext("job", 1), {
      instanceId: "instance",
      destination,
      format: options.format,
    });

    expect(result).toEqual({ instanceId: "instance", success: true });
    expect(mockGetBlockBlobClient).toHaveBeenCalledWith(
      expect.stringMatching(/^\.archive\/v1\.2\/a\.\.b\/[0-9a-f]{64}\.jsonl\.gz$/),
    );
  });
});
