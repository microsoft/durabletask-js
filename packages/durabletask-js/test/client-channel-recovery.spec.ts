// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as grpc from "@grpc/grpc-js";
import { StringValue } from "google-protobuf/google/protobuf/wrappers_pb";
import { TaskHubGrpcClient, TaskHubGrpcClientOptions } from "../src/client/client";
import { GrpcClient } from "../src/client/client-grpc";
import * as pb from "../src/proto/orchestrator_service_pb";
import * as lp from "../src/proto/large_payload_purge_pb";
import { TaskHubSidecarServiceService } from "../src/proto/orchestrator_service_grpc_pb";
import { LargePayloadPurgeService } from "../src/proto/large_payload_purge_grpc_pb";
import { Logger, NoOpLogger } from "../src/types/logger.type";

type UnaryHandler = grpc.handleUnaryCall<pb.GetInstanceRequest, pb.GetInstanceResponse>;

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 50));

function completedResponse(): pb.GetInstanceResponse {
  const state = new pb.OrchestrationState();
  state.setName("recovery");
  state.setOrchestrationstatus(pb.OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
  state.setOutput(new StringValue().setValue('"done"'));
  return new pb.GetInstanceResponse().setExists(true).setOrchestrationstate(state);
}

describe("Client gRPC channel recovery", () => {
  const server = new grpc.Server();
  let hostAddress: string;
  let client: TaskHubGrpcClient;
  let calls: { path: string; peer: string; metadata: grpc.Metadata }[];
  let retryNextCall: boolean;
  let waitHandler: UnaryHandler | undefined;

  const byCode: UnaryHandler = (call, callback) => {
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
  const record =
    (handler: () => UnaryHandler): UnaryHandler =>
    (call, callback) => {
      calls.push({ path: call.getPath(), peer: call.getPeer(), metadata: call.metadata });
      handler()(call, callback);
    };

  beforeAll(async () => {
    server.addService(TaskHubSidecarServiceService, {
      getInstance: record(() => byCode),
      waitForInstanceStart: record(() => waitHandler ?? byCode),
      waitForInstanceCompletion: record(() => waitHandler ?? byCode),
      streamInstanceHistory: (call: grpc.ServerWritableStream<pb.StreamInstanceHistoryRequest, pb.HistoryChunk>) => {
        call.emit("error", Object.assign(new Error("test stream failure"), { code: grpc.status.UNAVAILABLE }));
      },
    });
    server.addService(LargePayloadPurgeService, {
      setLargePayloadAutoPurge: (
        call: grpc.ServerUnaryCall<lp.SetLargePayloadAutoPurgeRequest, lp.SetLargePayloadAutoPurgeResponse>,
        callback: grpc.sendUnaryData<lp.SetLargePayloadAutoPurgeResponse>,
      ) => {
        calls.push({ path: call.getPath(), peer: call.getPeer(), metadata: call.metadata });
        callback(null, new lp.SetLargePayloadAutoPurgeResponse());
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
    waitHandler = undefined;
  });
  afterEach(async () => {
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

  function holdWaits(): { dispatched: Promise<void>; finish: () => void } {
    let dispatch!: () => void;
    let finish = () => {};
    const dispatched = new Promise<void>((resolve) => (dispatch = resolve));
    waitHandler = (_call, callback) => {
      finish = () => callback(null, completedResponse());
      dispatch();
    };
    return { dispatched, finish: () => finish() };
  }

  const active = () => client["_activeChannel"]!;
  const isShutDown = (channel: grpc.ChannelInterface) =>
    channel.getConnectivityState(false) === grpc.connectivityState.SHUTDOWN;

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
    const original = active();
    await fail(4, grpc.status.DEADLINE_EXCEEDED);
    await nextTurn();
    expect(active()).toBe(original);
    await fail(1, grpc.status.DEADLINE_EXCEEDED);
    await nextTurn();
    expect(active()).not.toBe(original);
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
      const original = active();
      const wait = (code: grpc.status) =>
        new Promise((resolve) => {
          const request = new pb.GetInstanceRequest().setInstanceid(String(code));
          client["_stub"][method](request, (error) => resolve(error?.code));
        });
      await fail(1);
      await expect(wait(grpc.status.DEADLINE_EXCEEDED)).resolves.toBe(grpc.status.DEADLINE_EXCEEDED);
      await fail(1);
      await nextTurn();
      expect(active()).toBe(original);
      await expect(wait(grpc.status.UNAVAILABLE)).resolves.toBe(grpc.status.UNAVAILABLE);
      await nextTurn();
      expect(active()).not.toBe(original);
    },
  );

  it.each([grpc.status.OK, grpc.status.INVALID_ARGUMENT])("resets the failure streak on status %s", async (code) => {
    create({ channelRecreateFailureThreshold: 2 });
    const original = active();
    await fail(1);
    if (code === grpc.status.OK) await client.getOrchestrationState("0");
    else await fail(1, code);
    await fail(1);
    await nextTurn();
    expect(active()).toBe(original);
    await fail(1);
    await nextTurn();
    expect(active()).not.toBe(original);
  });

  it.each(["abort", "timeout"] as const)("keeps the streak when a wait is cancelled locally by %s", async (cause) => {
    create({ channelRecreateFailureThreshold: 2 });
    const original = active();
    await fail(1);
    const held = holdWaits();
    const controller = new AbortController();
    const wait = client.waitForOrchestrationStart("held", false, cause === "timeout" ? 0.2 : 30, controller.signal);
    await held.dispatched;
    if (cause === "abort") controller.abort(new Error("caller stopped waiting"));
    await expect(wait).rejects.toThrow(cause === "abort" ? "caller stopped waiting" : "Timed out");
    await settle();
    expect(client["_consecutiveChannelFailures"]).toBe(1);
    await fail(1);
    await nextTurn();
    expect(active()).not.toBe(original);
  });

  it("resets the streak when the peer returns CANCELLED", async () => {
    create({ channelRecreateFailureThreshold: 2 });
    const original = active();
    await fail(1);
    waitHandler = (_call, callback) => callback({ code: grpc.status.CANCELLED, message: "peer cancelled" });
    await expect(client.waitForOrchestrationStart("cancelled")).rejects.toMatchObject({ code: grpc.status.CANCELLED });
    await fail(1);
    await nextTurn();
    expect(active()).toBe(original);
  });

  it("ignores streaming failures", async () => {
    create({ channelRecreateFailureThreshold: 1 });
    const original = active();
    await expect(client.getOrchestrationHistory("stream")).rejects.toThrow("test stream failure");
    await nextTurn();
    expect(active()).toBe(original);
  });

  it("dispatches calls delayed by metadata on the replacement channel", async () => {
    let hold: Promise<void> | undefined;
    create({
      channelRecreateFailureThreshold: 1,
      metadataGenerator: async () => {
        const gate = hold;
        hold = undefined;
        await gate;
        return new grpc.Metadata();
      },
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    hold = gate;
    const purge = client.setLargePayloadAutoPurge(false);
    hold = gate;
    const state = client.getOrchestrationState("0");
    const original = active();
    await fail(1);
    await nextTurn();
    expect(active()).not.toBe(original);
    expect(isShutDown(original.channel)).toBe(true);
    release();
    await expect(purge).resolves.toBeUndefined();
    await expect(state).resolves.toBeUndefined();
    expect(calls.map((call) => call.path)).toEqual(
      expect.arrayContaining([
        LargePayloadPurgeService.setLargePayloadAutoPurge.path,
        TaskHubSidecarServiceService.getInstance.path,
      ]),
    );
  });

  it("retries a completion wait on the replacement channel after rotation during backoff", async () => {
    create({ channelRecreateFailureThreshold: 1 });
    const original = active();
    let attempts = 0;
    waitHandler = (_call, callback) => {
      if (++attempts > 1) {
        callback(null, completedResponse());
        return;
      }
      callback({ code: grpc.status.DEADLINE_EXCEEDED, message: "server wait deadline" });
      void client.getOrchestrationState(String(grpc.status.UNAVAILABLE)).catch(() => undefined);
    };
    await expect(client.waitForOrchestrationCompletion("rotating", true, 5)).resolves.toMatchObject({
      serializedOutput: '"done"',
    });
    const waits = calls.filter((call) => call.path === TaskHubSidecarServiceService.waitForInstanceCompletion.path);
    expect(waits).toHaveLength(2);
    expect(waits[1].peer).not.toBe(waits[0].peer);
    expect(active()).not.toBe(original);
    expect(isShutDown(original.channel)).toBe(true);
  });

  it("closes idle retired channels immediately and drains only the channel with an active wait", async () => {
    create({ channelRecreateFailureThreshold: 1, minChannelRecreateIntervalMs: 0 });
    const channels = [active()];
    const held = holdWaits();
    const wait = client.waitForOrchestrationStart("held", false, 30);
    await held.dispatched;
    for (let i = 0; i < 3; i++) {
      await fail(1);
      await nextTurn();
      channels.push(active());
    }
    expect(new Set(channels).size).toBe(4);
    expect([...client["_retiredChannels"]]).toEqual([channels[0]]);
    expect(channels[0].closeTimer).toBeDefined();
    expect(isShutDown(channels[0].channel)).toBe(false);
    expect(channels.slice(1, -1).every((channel) => isShutDown(channel.channel))).toBe(true);
    expect(isShutDown(channels[3].channel)).toBe(false);

    held.finish();
    await expect(wait).resolves.toBeDefined();
    await settle();
    expect(client["_retiredChannels"].size).toBe(0);
    expect(isShutDown(channels[0].channel)).toBe(true);
  });

  it("closes a busy retired channel after its 30 second grace period", async () => {
    create({ channelRecreateFailureThreshold: 1 });
    const setTimer = jest.spyOn(global, "setTimeout");
    const original = active();
    const held = holdWaits();
    const wait = client.waitForOrchestrationStart("held", false, 30);
    await held.dispatched;
    await fail(1);
    await nextTurn();
    const index = setTimer.mock.results.findIndex((result) => result.value === original.closeTimer);
    expect(setTimer.mock.calls[index][1]).toBe(30_000);
    setTimer.mock.calls[index][0]();
    expect(isShutDown(original.channel)).toBe(true);
    expect(client["_retiredChannels"].size).toBe(0);
    held.finish();
    await wait.catch(() => undefined);
  });

  it("allows only one recreation in flight and cools down even after a failed attempt", async () => {
    create({ channelRecreateFailureThreshold: 1 });
    const original = active();
    const clock = jest.spyOn(performance, "now").mockReturnValue(0);
    const createChannel = jest.spyOn(GrpcClient.prototype, "createChannel").mockImplementationOnce(() => {
      throw new Error("test recreation failure");
    });
    await Promise.all([fail(1), fail(1), fail(1)]);
    await nextTurn();
    expect(createChannel).toHaveBeenCalledTimes(1);
    expect(active()).toBe(original);
    clock.mockReturnValue(29_999);
    await fail(1);
    await nextTurn();
    expect(createChannel).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(30_000);
    await fail(1);
    await nextTurn();
    expect(createChannel).toHaveBeenCalledTimes(2);
    expect(active()).not.toBe(original);
  });

  it("recreates the channel and contains errors when the logger throws", async () => {
    const boom = () => {
      throw new Error("logger failure");
    };
    const logger: Logger = { error: boom, warn: boom, info: boom, debug: boom };
    create({ channelRecreateFailureThreshold: 1, logger });
    const original = active();
    await fail(1);
    await nextTurn();
    expect(active()).not.toBe(original);

    jest.spyOn(GrpcClient.prototype, "createChannel").mockImplementationOnce(() => {
      throw new Error("test recreation failure");
    });
    expect(() => client["_recreateChannel"](1)).not.toThrow();
  });

  it.each(["warning", "creation"] as const)(
    "does not publish a replacement when the client stops during the recovery %s",
    async (stage) => {
      let stopped: Promise<void> | undefined;
      let created: grpc.ChannelInterface | undefined;
      const logger = new NoOpLogger();
      if (stage === "warning") {
        jest.spyOn(logger, "logEvent").mockImplementation((_level, event) => {
          if (event.eventId === 80) stopped ??= client.stop();
        });
      }
      create({ channelRecreateFailureThreshold: 1, logger });
      const real = GrpcClient.prototype.createChannel;
      const createChannel = jest.spyOn(GrpcClient.prototype, "createChannel").mockImplementation(function (
        this: GrpcClient,
        ...args: Parameters<GrpcClient["createChannel"]>
      ) {
        stopped ??= client.stop();
        created = real.apply(this, args);
        return created;
      });
      const original = active();
      await fail(1);
      await nextTurn();
      await stopped;
      expect(active()).toBe(original);
      if (stage === "warning") expect(createChannel).not.toHaveBeenCalled();
      else expect(isShutDown(created!)).toBe(true);

      const received = calls.length;
      await expect(client.getOrchestrationState("0")).rejects.toBeDefined();
      expect(calls).toHaveLength(received);
    },
  );

  it.each(["interceptor", "start"] as const)(
    "does not count a call whose %s throws synchronously, so the idle channel closes on rotation",
    async (stage) => {
      const failure = new Error(`test ${stage} failure`);
      let throwNext = false;
      const interceptor: grpc.Interceptor = (options, nextCall) => {
        if (throwNext && stage === "interceptor") throw failure;
        return new grpc.InterceptingCall(nextCall(options), {
          start: (metadata, listener, next) => {
            if (throwNext) throw failure;
            next(metadata, listener);
          },
        });
      };
      create({ channelRecreateFailureThreshold: 1, options: { interceptors: [interceptor] } });
      const original = active();
      throwNext = true;
      await expect(client.getOrchestrationState("0")).rejects.toBe(failure);
      throwNext = false;
      expect(original.calls).toBe(0);
      expect(client["_consecutiveChannelFailures"]).toBe(0);

      await fail(1);
      await nextTurn();
      expect(active()).not.toBe(original);
      expect(client["_retiredChannels"].size).toBe(0);
      expect(isShutDown(original.channel)).toBe(true);
    },
  );

  it("cancels a queued recreation when the client closes", async () => {
    create({ channelRecreateFailureThreshold: 1 });
    const createChannel = jest.spyOn(GrpcClient.prototype, "createChannel");
    await fail(1);
    await client.stop();
    await nextTurn();
    expect(createChannel).not.toHaveBeenCalled();
  });

  it("does not recreate a supplied channel", async () => {
    const external = new grpc.Client(hostAddress, grpc.credentials.createInsecure());
    create({ channelRecreateFailureThreshold: 1, options: { channelOverride: external.getChannel() } });
    await fail(1);
    await nextTurn();
    expect(client["_activeChannel"]).toBeUndefined();
    external.close();
  });
});
