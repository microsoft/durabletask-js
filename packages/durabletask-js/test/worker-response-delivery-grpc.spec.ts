// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as grpc from "@grpc/grpc-js";
import { Empty } from "google-protobuf/google/protobuf/empty_pb";
import * as pb from "../src/proto/orchestrator_service_pb";
import * as stubs from "../src/proto/orchestrator_service_grpc_pb";
import { ExponentialBackoff } from "../src/utils/backoff.util";
import { raceWithTimeout } from "../src/utils/timeout.util";
import { TaskHubGrpcWorker } from "../src/worker/task-hub-grpc-worker";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => (resolve = complete));
  return { promise, resolve };
}

describe("Worker response retries over gRPC", () => {
  let server: grpc.Server;
  let worker: TaskHubGrpcWorker;
  let activity: jest.Mock;
  let logger: { error: jest.Mock; warn: jest.Mock; info: jest.Mock; debug: jest.Mock };

  beforeEach(() => {
    server = new grpc.Server();
    activity = jest.fn(() => 42);
    logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };
  });

  afterEach(async () => {
    try {
      if (worker?.["_isRunning"]) await worker.stop();
    } finally {
      server.forceShutdown();
      jest.restoreAllMocks();
    }
  });

  async function start(
    completeActivityTask: stubs.ITaskHubSidecarServiceServer["completeActivityTask"],
    options: {
      reconnectOnUnconfirmedAbandonment?: boolean;
      abandonTaskActivityWorkItem?: stubs.ITaskHubSidecarServiceServer["abandonTaskActivityWorkItem"];
      onStream?: (stream: grpc.ServerWritableStream<pb.GetWorkItemsRequest, pb.WorkItem>) => void;
    } = {},
  ) {
    const firstStream = deferred<grpc.ServerWritableStream<pb.GetWorkItemsRequest, pb.WorkItem>>();
    server.addService(stubs.TaskHubSidecarServiceService, {
      hello: (_call: grpc.ServerUnaryCall<Empty, Empty>, callback: grpc.sendUnaryData<Empty>) =>
        callback(null, new Empty()),
      getWorkItems: (call: grpc.ServerWritableStream<pb.GetWorkItemsRequest, pb.WorkItem>) => {
        call.once("cancelled", () => call.end());
        call.write(new pb.WorkItem().setHealthping(new pb.HealthPing()));
        firstStream.resolve(call);
        options.onStream?.(call);
      },
      completeActivityTask,
      ...(options.abandonTaskActivityWorkItem && { abandonTaskActivityWorkItem: options.abandonTaskActivityWorkItem }),
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, boundPort) =>
        error ? reject(error) : resolve(boundPort),
      );
    });
    worker = new TaskHubGrpcWorker({
      hostAddress: `127.0.0.1:${port}`,
      logger,
      shutdownTimeoutMs: 100,
      reconnectOnUnconfirmedAbandonment: options.reconnectOnUnconfirmedAbandonment,
      options: {
        "grpc.enable_retries": 1,
        "grpc.service_config": JSON.stringify({
          methodConfig: [
            {
              name: [{}],
              retryPolicy: {
                maxAttempts: 5,
                initialBackoff: "0.001s",
                maxBackoff: "0.001s",
                backoffMultiplier: 1,
                retryableStatusCodes: ["INTERNAL"],
              },
            },
          ],
        }),
      },
    });
    worker.addNamedActivity("answer", activity);
    await worker.start();
    return raceWithTimeout(firstStream.promise, 5000);
  }

  function workItem() {
    return new pb.WorkItem()
      .setCompletiontoken("answer-token")
      .setActivityrequest(
        new pb.ActivityRequest()
          .setName("answer")
          .setTaskid(42)
          .setOrchestrationinstance(new pb.OrchestrationInstance().setInstanceid("answer-instance")),
      );
  }

  it("resends a computed result after committed headers prevent a transport retry", async () => {
    const requests: pb.ActivityResponse[] = [];
    const finished = deferred();
    const stream = await start((call, callback) => {
      requests.push(call.request);
      call.sendMetadata(new grpc.Metadata());
      if (requests.length === 1) callback({ code: grpc.status.INTERNAL, message: "transient delivery failure" });
      else {
        callback(null, new pb.CompleteTaskResponse());
        finished.resolve();
      }
    });
    logger.error.mockImplementation(() => finished.resolve());
    const send = jest.spyOn(worker["_stub"]!, "completeActivityTask");
    stream.write(workItem());
    await raceWithTimeout(finished.promise, 5000);
    await Promise.all(worker["_pendingWorkItems"]);

    expect(requests).toHaveLength(2);
    expect(requests[1].serializeBinary()).toEqual(requests[0].serializeBinary());
    expect(requests[1].getCompletiontoken()).toBe("answer-token");
    expect(requests[1].getResult()?.getValue()).toBe("42");
    expect(send).toHaveBeenCalledTimes(2);
    expect(activity).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each(["metadata", "RPC"] as const)("stop cancels the first response during %s", async (phase) => {
    const received = deferred();
    const cancelled = deferred();
    const metadataStarted = deferred();
    const metadata = deferred<grpc.Metadata>();
    const requests: pb.ActivityResponse[] = [];
    let finishResponse = () => {};
    const stream = await start((call, callback) => {
      requests.push(call.request);
      received.resolve();
      if (phase === "RPC") {
        finishResponse = () => callback(null, new pb.CompleteTaskResponse());
        call.once("cancelled", () => cancelled.resolve());
      } else callback(null, new pb.CompleteTaskResponse());
    });
    if (phase === "metadata") {
      worker["_metadataGenerator"] = () => {
        metadataStarted.resolve();
        return metadata.promise;
      };
    }
    const send = jest.spyOn(worker["_stub"]!, "completeActivityTask");
    let cancel: jest.SpyInstance | undefined;
    try {
      stream.write(workItem());
      await raceWithTimeout(phase === "metadata" ? metadataStarted.promise : received.promise, 5000);
      if (phase === "RPC") {
        const call = send.mock.results[0].value as grpc.ClientUnaryCall;
        cancel = jest.spyOn(call, "cancel");
      }
      await worker.stop();
      if (phase === "RPC") expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      metadata.resolve(new grpc.Metadata());
      finishResponse();
    }
    await raceWithTimeout(Promise.all(worker["_pendingWorkItems"]), 5000);
    if (phase === "RPC") {
      await raceWithTimeout(cancelled.promise, 5000);
    }
    expect(send).toHaveBeenCalledTimes(phase === "RPC" ? 1 : 0);
    expect(requests).toHaveLength(phase === "RPC" ? 1 : 0);
    expect(activity).toHaveBeenCalledTimes(1);
    expect(worker["_pendingWorkItems"].size).toBe(0);
  });

  function shortenResponseBackoff() {
    const wait = ExponentialBackoff.prototype.wait;
    jest.spyOn(ExponentialBackoff.prototype, "wait").mockImplementation(function (
      this: ExponentialBackoff,
      signal,
      onDelay,
    ) {
      // Keep real retry accounting but shorten response backoff for this transport test.
      if (this["_initialDelayMs"] === 200) this["_currentDelayMs"] = 1;
      return wait.call(this, signal, onDelay);
    });
  }

  it.each([
    [grpc.status.UNAVAILABLE, 10],
    [grpc.status.NOT_FOUND, 1],
  ])("redelivers on a fresh stream when completion and abandon both return status %s", async (status, sends) => {
    shortenResponseBackoff();
    const released = deferred();
    const finished = deferred<pb.ActivityResponse>();
    const completions: string[] = [];
    const abandons: string[] = [];
    let streams = 0;
    const first = await start(
      (call, callback) => {
        completions.push(call.request.getCompletiontoken());
        if (call.request.getCompletiontoken() === "answer-token") {
          callback({ code: status, message: "completion rejected" });
        } else {
          callback(null, new pb.CompleteTaskResponse());
          finished.resolve(call.request);
        }
      },
      {
        reconnectOnUnconfirmedAbandonment: true,
        abandonTaskActivityWorkItem: (call, callback) => {
          abandons.push(call.request.getCompletiontoken());
          first.write(new pb.WorkItem().setHealthping(new pb.HealthPing()));
          callback({ code: status, message: "abandonment rejected" });
        },
        onStream: (stream) => {
          if (++streams === 1) stream.once("cancelled", released.resolve);
          else void released.promise.then(() => stream.write(workItem().setCompletiontoken("redelivery-token")));
        },
      },
    );
    first.write(workItem());
    const response = await raceWithTimeout(finished.promise, 5000);
    expect(streams).toBe(2);
    expect(completions).toEqual([...Array(sends).fill("answer-token"), "redelivery-token"]);
    expect(abandons).toEqual(Array(sends).fill("answer-token"));
    expect(response.getResult()?.getValue()).toBe("42");
    expect(activity).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["default backend", undefined, grpc.status.PERMISSION_DENIED, undefined],
    ["default backend NOT_FOUND", undefined, grpc.status.NOT_FOUND, undefined],
    ["completion NOT_FOUND followed by confirmed abandon", true, grpc.status.NOT_FOUND, grpc.status.OK],
    ["confirmed abandon", true, grpc.status.PERMISSION_DENIED, grpc.status.OK],
  ] as const)("keeps handling work on the original stream: %s", async (_label, recovery, completion, abandon) => {
    const failed = deferred();
    const finished = deferred();
    let streams = 0;
    const abandons: string[] = [];
    const first = await start(
      (call, callback) => {
        if (call.request.getCompletiontoken() === "answer-token") {
          callback({ code: completion, message: "completion rejected" });
          failed.resolve();
        } else {
          callback(null, new pb.CompleteTaskResponse());
          finished.resolve();
        }
      },
      {
        reconnectOnUnconfirmedAbandonment: recovery,
        onStream: () => streams++,
        abandonTaskActivityWorkItem: (call, callback) => {
          abandons.push(call.request.getCompletiontoken());
          callback(
            abandon === grpc.status.OK ? null : { code: abandon ?? grpc.status.INTERNAL },
            new pb.AbandonActivityTaskResponse(),
          );
        },
      },
    );
    first.write(workItem());
    await raceWithTimeout(failed.promise, 5000);
    await raceWithTimeout(Promise.all(worker["_pendingWorkItems"]), 5000);
    first.write(workItem().setCompletiontoken("unrelated-token"));
    await raceWithTimeout(finished.promise, 5000);
    expect(streams).toBe(1);
    expect(abandons).toEqual(abandon === undefined ? [] : ["answer-token"]);
  });

  it("can re-execute on the same stream after an oversized result is rejected and abandonment is accepted", async () => {
    const finished = deferred();
    const abandons: string[] = [];
    let streams = 0;
    const first = await start(
      (_call, callback) => callback({ code: grpc.status.RESOURCE_EXHAUSTED, message: "result too large" }),
      {
        reconnectOnUnconfirmedAbandonment: true,
        onStream: () => streams++,
        abandonTaskActivityWorkItem: (call, callback) => {
          abandons.push(call.request.getCompletiontoken());
          callback(null, new pb.AbandonActivityTaskResponse());
          if (abandons.length === 1) first.write(workItem().setCompletiontoken("redelivery-token"));
          else finished.resolve();
        },
      },
    );
    first.write(workItem());
    await raceWithTimeout(finished.promise, 5000);
    await Promise.all(worker["_pendingWorkItems"]);
    expect(streams).toBe(1);
    expect(abandons).toEqual(["answer-token", "redelivery-token"]);
    expect(activity).toHaveBeenCalledTimes(2);
  });

  it("bounds SDK sends to ten without overriding configured transport retries", async () => {
    shortenResponseBackoff();
    const attempts: grpc.MetadataValue[][] = [];
    const failed = deferred();
    logger.error.mockImplementation(() => failed.resolve());
    const stream = await start((call, callback) => {
      attempts.push(call.metadata.get("grpc-previous-rpc-attempts"));
      callback({ code: grpc.status.INTERNAL, message: "trailers-only failure" });
    });
    const send = jest.spyOn(worker["_stub"]!, "completeActivityTask");
    stream.write(workItem());
    await raceWithTimeout(failed.promise, 5000);
    await Promise.all(worker["_pendingWorkItems"]);

    expect(send).toHaveBeenCalledTimes(10);
    expect(attempts).toEqual(Array.from({ length: 10 }, () => [[], ["1"], ["2"], ["3"], ["4"]]).flat());
    expect(activity).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
