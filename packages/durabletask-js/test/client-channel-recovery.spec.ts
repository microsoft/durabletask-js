// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as grpc from "@grpc/grpc-js";
import { TaskHubGrpcClient, TaskHubGrpcClientOptions } from "../src/client/client";
import { GrpcClient } from "../src/client/client-grpc";
import * as pb from "../src/proto/orchestrator_service_pb";
import { TaskHubSidecarServiceService } from "../src/proto/orchestrator_service_grpc_pb";
import { NoOpLogger } from "../src/types/logger.type";

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("Client gRPC channel recovery", () => {
  const server = new grpc.Server();
  let hostAddress: string;
  let client: TaskHubGrpcClient;
  let calls: { peer: string; metadata: grpc.Metadata }[];
  let retryNextCall: boolean;

  beforeAll(async () => {
    const unary: grpc.handleUnaryCall<pb.GetInstanceRequest, pb.GetInstanceResponse> = (call, callback) => {
      calls.push({ peer: call.getPeer(), metadata: call.metadata });
      const code = retryNextCall ? grpc.status.UNAVAILABLE : Number(call.request.getInstanceid());
      retryNextCall = false;
      if (code === grpc.status.OK) {
        const headers = new grpc.Metadata();
        headers.set("set-cookie", "ARRAffinity=affinity; Path=/");
        call.sendMetadata(headers);
        callback(null, new pb.GetInstanceResponse());
      } else {
        callback({ code, message: "test failure" });
      }
    };
    server.addService(TaskHubSidecarServiceService, {
      getInstance: unary,
      waitForInstanceStart: unary,
      waitForInstanceCompletion: unary,
      streamInstanceHistory: (call: grpc.ServerWritableStream<pb.StreamInstanceHistoryRequest, pb.HistoryChunk>) => {
        call.emit("error", Object.assign(new Error("test stream failure"), { code: grpc.status.UNAVAILABLE }));
      },
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, port) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
    hostAddress = `127.0.0.1:${port}`;
  });

  afterAll(() => server.forceShutdown());
  beforeEach(() => {
    calls = [];
    retryNextCall = false;
  });
  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await client.stop();
  });

  function create(options: Omit<TaskHubGrpcClientOptions, "hostAddress"> = {}): void {
    client = new TaskHubGrpcClient({ hostAddress, logger: new NoOpLogger(), ...options });
  }

  async function fail(count: number, code = grpc.status.UNAVAILABLE): Promise<void> {
    for (let i = 0; i < count; i++) {
      await expect(client.getOrchestrationState(String(code))).rejects.toMatchObject({ code });
    }
  }

  it("replaces the connection on the fifth failure without retrying the triggering call", async () => {
    const interceptor: grpc.Interceptor = (options, nextCall) =>
      new grpc.InterceptingCall(nextCall(options), {
        start: (metadata, listener, next) => {
          metadata.set("x-test-interceptor", "preserved");
          next(metadata, listener);
        },
      });
    create({
      credentials: grpc.credentials.createInsecure(),
      options: {
        interceptor_providers: [() => interceptor],
        "grpc.enable_retries": 1,
        "grpc.service_config": JSON.stringify({
          methodConfig: [
            {
              name: [{ service: "TaskHubSidecarService" }],
              retryPolicy: {
                maxAttempts: 2,
                initialBackoff: "0.001s",
                maxBackoff: "0.001s",
                backoffMultiplier: 1,
                retryableStatusCodes: ["UNAVAILABLE"],
              },
            },
          ],
        }),
      },
      metadataGenerator: async () => {
        const metadata = new grpc.Metadata();
        metadata.set("taskhub", "test-hub");
        return metadata;
      },
    });
    await client.getOrchestrationState("0");
    const original = client["_stub"];
    await fail(4, grpc.status.DEADLINE_EXCEEDED);
    await nextTurn();
    expect(client["_stub"]).toBe(original);
    await fail(1, grpc.status.DEADLINE_EXCEEDED);
    await nextTurn();
    expect(client["_stub"]).not.toBe(original);
    expect(calls).toHaveLength(6);
    retryNextCall = true;
    await expect(client.getOrchestrationState("0")).resolves.toBeUndefined();
    expect(calls).toHaveLength(8);
    expect(calls[6].peer).not.toBe(calls[0].peer);
    expect(calls[6].metadata.getMap()).toMatchObject({
      taskhub: "test-hub",
      "x-test-interceptor": "preserved",
      cookie: "ARRAffinity=affinity",
    });
  });

  it.each(["waitForInstanceStart", "waitForInstanceCompletion"] as const)(
    "resets the streak for an expected deadline on %s, but counts UNAVAILABLE",
    async (method) => {
      create({ channelRecreateFailureThreshold: 2 });
      const original = client["_stub"];
      const wait = (code: grpc.status) =>
        new Promise((resolve) => {
          const request = new pb.GetInstanceRequest().setInstanceid(String(code));
          client["_stub"][method](request, (error) => resolve(error?.code));
        });
      await fail(1);
      await expect(wait(grpc.status.DEADLINE_EXCEEDED)).resolves.toBe(grpc.status.DEADLINE_EXCEEDED);
      await fail(1);
      await nextTurn();
      expect(client["_stub"]).toBe(original);
      await expect(wait(grpc.status.UNAVAILABLE)).resolves.toBe(grpc.status.UNAVAILABLE);
      await nextTurn();
      expect(client["_stub"]).not.toBe(original);
    },
  );

  it.each([grpc.status.OK, grpc.status.INVALID_ARGUMENT])("resets the failure streak on status %s", async (code) => {
    create({ channelRecreateFailureThreshold: 2 });
    const original = client["_stub"];
    await fail(1);
    if (code === grpc.status.OK) await client.getOrchestrationState("0");
    else await fail(1, code);
    await fail(1);
    await nextTurn();
    expect(client["_stub"]).toBe(original);
    await fail(1);
    await nextTurn();
    expect(client["_stub"]).not.toBe(original);
  });

  it("ignores streaming failures", async () => {
    create({ channelRecreateFailureThreshold: 1 });
    const original = client["_stub"];
    await expect(client.getOrchestrationHistory("stream")).rejects.toThrow("test stream failure");
    await nextTurn();
    expect(client["_stub"]).toBe(original);
  });

  it("allows only one recreation in flight and cools down even after a failed attempt", async () => {
    create({ channelRecreateFailureThreshold: 1 });
    const original = client["_stub"];
    const clock = jest.spyOn(performance, "now").mockReturnValue(0);
    const generate = jest.spyOn(GrpcClient.prototype, "_generateClient").mockImplementationOnce(() => {
      throw new Error("test recreation failure");
    });
    await Promise.all([fail(1), fail(1), fail(1)]);
    await nextTurn();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(client["_stub"]).toBe(original);
    clock.mockReturnValue(29_999);
    await fail(1);
    await nextTurn();
    expect(generate).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(30_000);
    await fail(1);
    await nextTurn();
    expect(generate).toHaveBeenCalledTimes(2);
    expect(client["_stub"]).not.toBe(original);
  });

  it("gives the retired channel 30 seconds to drain", async () => {
    create({ channelRecreateFailureThreshold: 1 });
    const oldClose = jest.spyOn(client["_stub"], "close");
    await fail(1);
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "clearImmediate"] });
    await nextTurn();
    jest.advanceTimersByTime(29_999);
    expect(oldClose).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(oldClose).toHaveBeenCalledTimes(1);
  });

  it("cancels a queued recreation when the client closes", async () => {
    create({ channelRecreateFailureThreshold: 1 });
    const generate = jest.spyOn(GrpcClient.prototype, "_generateClient");
    await fail(1);
    await client.stop();
    expect(generate).not.toHaveBeenCalled();
  });

  it("does not recreate a supplied channel", async () => {
    const external = new grpc.Client(hostAddress, grpc.credentials.createInsecure());
    create({ channelRecreateFailureThreshold: 1, options: { channelOverride: external.getChannel() } });
    const original = client["_stub"];
    await fail(1);
    await nextTurn();
    expect(client["_stub"]).toBe(original);
  });
});
