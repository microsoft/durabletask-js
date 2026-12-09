// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as grpc from "@grpc/grpc-js";
import { Empty } from "google-protobuf/google/protobuf/empty_pb";
import * as pb from "../src/proto/orchestrator_service_pb";
import * as stubs from "../src/proto/orchestrator_service_grpc_pb";
import { GrpcClient } from "../src/client/client-grpc";
import { TaskHubGrpcClient } from "../src/client/client";
import { CookieJar, withCookieJar } from "../src/utils/cookie-jar";
import { TaskHubGrpcWorker, TaskHubGrpcWorkerOptions } from "../src/worker/task-hub-grpc-worker";

const HOST = "backend.example.com";

async function until(condition: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("CookieJar", () => {
  const path = "/TaskHubSidecarService/Hello";

  it("sends a learned cookie and replaces it by name and path", () => {
    const jar = new CookieJar(HOST, false);
    jar.learn("affinity=a; Path=/", path);
    jar.learn("other=b", path);
    jar.learn("affinity=c; Path=/", path);
    expect(jar.header(path)?.split("; ").sort()).toEqual(["affinity=c", "other=b"]);
  });

  it("deletes with Max-Age=0 and with a past Expires", () => {
    const jar = new CookieJar(HOST, false);
    jar.learn("a=1; Path=/", path);
    jar.learn("b=2; Path=/", path);
    jar.learn("a=1; Path=/; Max-Age=0", path);
    jar.learn("b=2; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT", path);
    expect(jar.header(path)).toBeUndefined();
  });

  it("applies a set followed by a delete in arrival order", () => {
    const jar = new CookieJar(HOST, false);
    jar.learn("a=1; Path=/", path);
    jar.learn("a=1; Path=/; Max-Age=0", path);
    expect(jar.header(path)).toBeUndefined();
  });

  it("holds back a Secure cookie on a plaintext channel", () => {
    const jar = new CookieJar(HOST, false);
    jar.learn("a=1; Path=/; Secure", path);
    expect(jar.header(path)).toBeUndefined();
    const secureJar = new CookieJar(HOST, true);
    secureJar.learn("a=1; Path=/; Secure", path);
    expect(secureJar.header(path)).toBe("a=1");
  });

  it("scopes a cookie to its path", () => {
    const jar = new CookieJar(HOST, false);
    jar.learn("a=1; Path=/TaskHubSidecarService", path);
    expect(jar.header("/TaskHubSidecarService/GetWorkItems")).toBe("a=1");
    expect(jar.header("/TaskHubSidecarServiceOther/Hello")).toBeUndefined();
  });

  it("uses the request directory as the default path", () => {
    const jar = new CookieJar(HOST, false);
    jar.learn("a=1", "/pkg.Service/Hello");
    expect(jar.header("/pkg.Service/Complete")).toBe("a=1");
    expect(jar.header("/other.Service/Complete")).toBeUndefined();
  });

  it.each([
    ["Domain=backend.example.com", true],
    ["Domain=.Example.com", true],
    ["Domain=other.example.org", false],
    ["Domain=end.backend.example.com", false],
    ["Domain=com.", false],
  ])("handles %s", (attribute, accepted) => {
    const jar = new CookieJar(HOST, false);
    jar.learn(`a=1; Path=/; ${attribute}`, path);
    expect(jar.header(path)).toBe(accepted ? "a=1" : undefined);
  });

  it("does not match a domain suffix on an IP address", () => {
    const jar = new CookieJar("10.0.0.1", false);
    jar.learn("a=1; Path=/; Domain=0.0.1", path);
    expect(jar.header(path)).toBeUndefined();
  });

  it.each(["=1", "no-equals", "bad name=1", "a=b c", 'a="x', "a=\u00e9"])("ignores the invalid cookie %j", (cookie) => {
    const jar = new CookieJar(HOST, false);
    jar.learn(cookie, path);
    expect(jar.header(path)).toBeUndefined();
  });
  it("keeps a quoted value as the backend sent it", () => {
    const jar = new CookieJar(HOST, false);
    jar.learn('affinity="silo-a"; Path=/', path);
    expect(jar.header(path)).toBe('affinity="silo-a"');
  });

  it("drops the oldest cookie over the limit and ignores an oversized one", () => {
    const jar = new CookieJar(HOST, false);
    jar.learn(`big=${"x".repeat(4096)}; Path=/`, path);
    expect(jar.header(path)).toBeUndefined();
    for (let i = 0; i < 30; i++) jar.learn(`c${i}=v; Path=/`, path);
    const names = jar
      .header(path)!
      .split("; ")
      .map((pair) => pair.split("=")[0]);
    expect(names).toHaveLength(20);
    expect(names[0]).toBe("c10");
    expect(names[19]).toBe("c29");
  });

  it("evicts the least recently set cookie, not one the backend refreshed", () => {
    const jar = new CookieJar(HOST, false);
    for (let i = 0; i < 20; i++) jar.learn(`c${i}=v; Path=/`, path);

    // Refreshing at the limit evicts nothing.
    jar.learn("c0=new; Path=/", path);
    let pairs = jar.header(path)!.split("; ");
    expect(pairs).toHaveLength(20);
    expect(pairs).toContain("c0=new");
    expect(pairs).toContain("c1=v");

    // A new cookie then evicts c1, the oldest cookie that was not refreshed.
    jar.learn("c20=v; Path=/", path);
    pairs = jar.header(path)!.split("; ");
    expect(pairs).toHaveLength(20);
    expect(new Set(pairs).size).toBe(20);
    expect(pairs).toContain("c0=new");
    expect(pairs).toContain("c20=v");
    expect(pairs).not.toContain("c1=v");
  });

  it("does not re-add a cookie whose refresh expires it", () => {
    const jar = new CookieJar(HOST, false);
    for (let i = 0; i < 20; i++) jar.learn(`c${i}=v; Path=/`, path);
    jar.learn("c5=v; Path=/; Max-Age=0", path);
    jar.learn("c20=v; Path=/", path);

    const pairs = jar.header(path)!.split("; ");
    expect(pairs).toHaveLength(20);
    expect(pairs).not.toContain("c5=v");
    expect(pairs).toContain("c0=v");
    expect(pairs).toContain("c20=v");
  });

  it("leaves out the cookies the caller names itself", () => {
    const jar = new CookieJar(HOST, false);
    jar.learn("affinity=silo-a; Path=/", path);
    jar.learn("other=1; Path=/", path);
    expect(jar.header(path, new Set(["affinity"]))).toBe("other=1");
    expect(jar.header(path, new Set(["affinity", "other"]))).toBeUndefined();
  });
});

describe("withCookieJar", () => {
  const existing: grpc.Interceptor = (options, next) => new grpc.InterceptingCall(next(options));

  it.each(["ipv4:127.0.0.1:443", "ipv6:[::1]:443", "unix:/tmp/socket", "xds:///service", "dns:///"])(
    "adds no jar for %s",
    (target) => {
      expect(withCookieJar(undefined, target, true)).toBeUndefined();
    },
  );

  it.each(["channelOverride", "channelFactoryOverride", "callInvocationTransformer"])(
    "adds no jar when the caller sets %s, because the call may go to another host",
    (name) => {
      const options = { [name]: () => undefined };
      expect(withCookieJar(options, `${HOST}:443`, true)).toBe(options);
    },
  );

  it("appends to interceptors or to interceptor_providers, never both", () => {
    const withInterceptors = withCookieJar({ interceptors: [existing] }, `${HOST}:443`, true)!;
    expect(withInterceptors.interceptors).toHaveLength(2);
    expect(withInterceptors.interceptors![0]).toBe(existing);
    expect(withInterceptors.interceptor_providers).toBeUndefined();

    const withProviders = withCookieJar({ interceptor_providers: [() => existing] }, `${HOST}:443`, true)!;
    expect(withProviders.interceptor_providers).toHaveLength(2);
    expect(withProviders.interceptors).toBeUndefined();
  });

  it("appends to interceptors when interceptor_providers is empty", () => {
    const options = withCookieJar({ interceptor_providers: [], interceptors: [existing] }, `${HOST}:443`, true)!;
    expect(options.interceptors).toHaveLength(2);
    // grpc-js throws when both lists have entries.
    new grpc.Client(`${HOST}:443`, grpc.credentials.createInsecure(), options).close();
  });
});

describe("Cookie replay over gRPC", () => {
  let server: grpc.Server;
  let workers: TaskHubGrpcWorker[];
  let clients: TaskHubGrpcClient[];

  beforeEach(() => {
    server = new grpc.Server();
    workers = [];
    clients = [];
  });

  afterEach(async () => {
    try {
      await Promise.all([
        ...workers.filter((worker) => worker["_isRunning"]).map((worker) => worker.stop()),
        ...clients.map((client) => client.stop()),
      ]);
    } finally {
      server.forceShutdown();
    }
  });

  interface Seen {
    method: string;
    cookie: string[];
  }

  interface ServeOptions {
    initialCookies?: (method: string) => string[];
    // Fails the first completion with INTERNAL (the worker retries it) and sets this cookie in the trailers.
    trailerCookieOnFirstFailure?: string;
  }

  async function serve({ initialCookies = () => [], trailerCookieOnFirstFailure }: ServeOptions = {}) {
    const seen: Seen[] = [];
    const streams: grpc.ServerWritableStream<pb.GetWorkItemsRequest, pb.WorkItem>[] = [];
    let failed = false;
    const record = (method: string, call: { metadata: grpc.Metadata; sendMetadata: (md: grpc.Metadata) => void }) => {
      seen.push({ method, cookie: call.metadata.get("cookie").map(String) });
      const metadata = new grpc.Metadata();
      for (const cookie of initialCookies(method)) metadata.add("set-cookie", cookie);
      call.sendMetadata(metadata);
    };
    server.addService(stubs.TaskHubSidecarServiceService, {
      hello: (call: grpc.ServerUnaryCall<Empty, Empty>, callback: grpc.sendUnaryData<Empty>) => {
        record("hello", call);
        callback(null, new Empty());
      },
      getWorkItems: (call: grpc.ServerWritableStream<pb.GetWorkItemsRequest, pb.WorkItem>) => {
        record("getWorkItems", call);
        call.once("cancelled", () => call.end());
        streams.push(call);
      },
      completeActivityTask: (
        call: grpc.ServerUnaryCall<pb.ActivityResponse, pb.CompleteTaskResponse>,
        callback: grpc.sendUnaryData<pb.CompleteTaskResponse>,
      ) => {
        record("completeActivityTask", call);
        if (trailerCookieOnFirstFailure && !failed) {
          failed = true;
          const trailers = new grpc.Metadata();
          trailers.add("set-cookie", trailerCookieOnFirstFailure);
          callback({ code: grpc.status.INTERNAL, details: "retry" }, null, trailers);
          return;
        }
        callback(null, new pb.CompleteTaskResponse());
      },
      getInstance: (
        call: grpc.ServerUnaryCall<pb.GetInstanceRequest, pb.GetInstanceResponse>,
        callback: grpc.sendUnaryData<pb.GetInstanceResponse>,
      ) => {
        record("getInstance", call);
        callback(null, new pb.GetInstanceResponse());
      },
      streamInstanceHistory: (call: grpc.ServerWritableStream<pb.StreamInstanceHistoryRequest, pb.HistoryChunk>) => {
        record("streamInstanceHistory", call);
        call.end();
      },
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, boundPort) =>
        error ? reject(error) : resolve(boundPort),
      );
    });
    const cookies = (method: string) => seen.filter((call) => call.method === method).map((call) => call.cookie);
    return { seen, streams, port, cookies };
  }

  function newWorker(port: number, extra: TaskHubGrpcWorkerOptions = {}) {
    const worker = new TaskHubGrpcWorker({
      hostAddress: `localhost:${port}`,
      logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
      shutdownTimeoutMs: 100,
      ...extra,
    });
    worker.addNamedActivity("answer", () => 42);
    workers.push(worker);
    return worker;
  }

  function newClient(port: number) {
    const client = new TaskHubGrpcClient({ hostAddress: `localhost:${port}` });
    clients.push(client);
    return client;
  }

  function activityWorkItem() {
    return new pb.WorkItem()
      .setCompletiontoken("token")
      .setActivityrequest(
        new pb.ActivityRequest()
          .setName("answer")
          .setTaskid(1)
          .setOrchestrationinstance(new pb.OrchestrationInstance().setInstanceid("instance")),
      );
  }

  // Starts the worker, dispatches one activity and waits for the expected number of completion calls.
  async function runOneActivity(
    worker: TaskHubGrpcWorker,
    backend: Awaited<ReturnType<typeof serve>>,
    completions = 1,
  ) {
    const streamsBefore = backend.streams.length;
    await worker.start();
    await until(() => backend.streams.length > streamsBefore);
    backend.streams[backend.streams.length - 1].write(activityWorkItem());
    await until(() => backend.cookies("completeActivityTask").length >= completions);
  }

  const AFFINITY = "affinity=silo-a; Path=/; HttpOnly";
  const helloSetsAffinity = (method: string) => (method === "hello" ? [AFFINITY] : []);

  it("replays the cookie set on Hello to the work-item stream and to completions", async () => {
    const backend = await serve({ initialCookies: helloSetsAffinity });
    await runOneActivity(newWorker(backend.port), backend);

    expect(backend.cookies("hello")).toEqual([[]]);
    expect(backend.cookies("getWorkItems")).toEqual([["affinity=silo-a"]]);
    expect(backend.cookies("completeActivityTask")).toEqual([["affinity=silo-a"]]);
  });

  it("does not replay or learn cookies when a call overrides the host", async () => {
    let helloCount = 0;
    const backend = await serve({
      initialCookies: () => (helloCount++ === 1 ? ["other-host=secret; Path=/"] : [AFFINITY]),
    });
    const address = `localhost:${backend.port}`;
    const client = new GrpcClient(address, withCookieJar(undefined, address, false)!);
    const hello = (options: grpc.CallOptions = {}) =>
      new Promise<void>((resolve, reject) =>
        client.stub.hello(new Empty(), new grpc.Metadata(), options, (error) => (error ? reject(error) : resolve())),
      );

    try {
      await hello();
      await hello({ host: "other.example.com" });
      await hello();
    } finally {
      client.stub.close();
    }

    expect(backend.cookies("hello")).toEqual([[], [], ["affinity=silo-a"]]);
  });

  it("learns a cookie from the trailers of a failed completion and sends it on the retry", async () => {
    const backend = await serve({
      initialCookies: helloSetsAffinity,
      trailerCookieOnFirstFailure: "affinity=silo-b; Path=/",
    });
    await runOneActivity(newWorker(backend.port), backend, 2);

    expect(backend.cookies("completeActivityTask")).toEqual([["affinity=silo-a"], ["affinity=silo-b"]]);
  });

  it("stops sending a cookie after the backend expires it", async () => {
    const backend = await serve({
      initialCookies: (method) =>
        method === "hello" ? [AFFINITY] : method === "getWorkItems" ? ["affinity=; Path=/; Max-Age=0"] : [],
    });
    await runOneActivity(newWorker(backend.port), backend);

    expect(backend.cookies("getWorkItems")).toEqual([["affinity=silo-a"]]);
    expect(backend.cookies("completeActivityTask")).toEqual([[]]);
  });

  it("does not send a Secure cookie over a plaintext channel", async () => {
    const backend = await serve({
      initialCookies: (method) => (method === "hello" ? ["affinity=silo-a; Path=/; Secure"] : []),
    });
    await runOneActivity(newWorker(backend.port), backend);

    expect(backend.cookies("getWorkItems")).toEqual([[]]);
    expect(backend.cookies("completeActivityTask")).toEqual([[]]);
  });

  it("keeps the cookie when the worker recreates its channel", async () => {
    const backend = await serve({ initialCookies: helloSetsAffinity });
    const worker = newWorker(backend.port);
    await runOneActivity(worker, backend);

    // Same options the worker spreads into a recreated channel.
    const client = new GrpcClient(`localhost:${backend.port}`, {
      ...worker["_grpcChannelOptions"],
      "grpc.use_local_subchannel_pool": 1,
    });
    try {
      await new Promise<void>((resolve, reject) =>
        client.stub.hello(new Empty(), (error) => (error ? reject(error) : resolve())),
      );
    } finally {
      client.stub.close();
    }

    expect(backend.cookies("hello")).toEqual([[], ["affinity=silo-a"]]);
  });

  it("does not share cookies between workers", async () => {
    let hellos = 0;
    const backend = await serve({
      initialCookies: (method) => (method === "hello" && ++hellos === 1 ? [AFFINITY] : []),
    });
    await newWorker(backend.port).start();
    await until(() => backend.streams.length === 1);
    await newWorker(backend.port).start();
    await until(() => backend.streams.length === 2);

    expect(backend.cookies("getWorkItems")).toEqual([["affinity=silo-a"], []]);
  });

  it.each([
    ["keeps the caller's cookie and adds the jar's", "mine=1", "mine=1; affinity=silo-a"],
    ["lets the caller's cookie win over a jar cookie of the same name", "affinity=mine", "affinity=mine"],
  ])("%s", async (_title, callerCookie, expected) => {
    const backend = await serve({ initialCookies: helloSetsAffinity });
    const worker = newWorker(backend.port, {
      metadataGenerator: async () => {
        const metadata = new grpc.Metadata();
        metadata.set("cookie", callerCookie);
        return metadata;
      },
    });
    await runOneActivity(worker, backend);

    // The jar still learns from Hello, although the caller set a cookie of its own.
    expect(backend.cookies("hello")).toEqual([[callerCookie]]);
    expect(backend.cookies("getWorkItems")).toEqual([[expected]]);
    expect(backend.cookies("completeActivityTask")).toEqual([[expected]]);
  });

  it("replays a cookie learned on one client call to the next, and keeps it per client", async () => {
    const backend = await serve({ initialCookies: (method) => (method === "getInstance" ? [AFFINITY] : []) });
    const first = newClient(backend.port);
    await first.getOrchestrationState("a");
    await first.getOrchestrationState("a");
    await newClient(backend.port).getOrchestrationState("a");

    expect(backend.cookies("getInstance")).toEqual([[], ["affinity=silo-a"], []]);
  });

  it("learns a cookie that a client stream sets only in its headers", async () => {
    const backend = await serve({ initialCookies: (method) => (method === "streamInstanceHistory" ? [AFFINITY] : []) });
    const client = newClient(backend.port);
    await client.getOrchestrationHistory("a");
    await client.getOrchestrationState("a");

    expect(backend.cookies("getInstance")).toEqual([["affinity=silo-a"]]);
  });
});
