// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { InvocationContext } from "@azure/functions";
import { connectivityState } from "@grpc/grpc-js";
import { TaskHubGrpcClient } from "@microsoft/durabletask-js";
import { DurableFunctionsClient } from "../../src/client";
import { getClient } from "../../src/get-client";
import * as input from "../../src/input";

const CLIENT_CONFIG = {
  taskHubName: "functions-taskhub",
  rpcBaseUrl: "http://127.0.0.1:4711/rpc",
  requiredQueryStringParameters: "code=secret&taskHub=functions-taskhub",
};

describe("getClient", () => {
  const cachedClients: DurableFunctionsClient[] = [];

  afterAll(() => {
    for (const client of cachedClients) client["_stub"].close();
  });

  it("builds a DurableFunctionsClient from the durableClient binding value", () => {
    const clientInput = input.durableClient();
    const context = new InvocationContext({ options: { extraInputs: [clientInput] } });
    context.extraInputs.set(clientInput, JSON.stringify(CLIENT_CONFIG));

    const client = getClient(context);
    cachedClients.push(client);

    expect(client).toBeInstanceOf(DurableFunctionsClient);
    expect(client).toBeInstanceOf(TaskHubGrpcClient);
    expect(client.taskHubName).toBe("functions-taskhub");
  });

  it("accepts an already-parsed binding object", () => {
    const clientInput = input.durableClient();
    const context = new InvocationContext({ options: { extraInputs: [clientInput] } });
    // Use a distinct cache key so this exercises construction from an object, not a cache hit.
    context.extraInputs.set(clientInput, { ...CLIENT_CONFIG, taskHubName: "functions-taskhub-object" });

    const client = getClient(context);
    cachedClients.push(client);

    expect(client).toBeInstanceOf(DurableFunctionsClient);
    expect(client.taskHubName).toBe("functions-taskhub-object");
  });

  it("reuses one cached client per binding config and builds a new one for a different config", () => {
    const clientInput = input.durableClient();
    const context = new InvocationContext({ options: { extraInputs: [clientInput] } });
    context.extraInputs.set(clientInput, JSON.stringify({ ...CLIENT_CONFIG, taskHubName: "functions-taskhub-cache" }));

    const first = getClient(context);
    cachedClients.push(first);
    const second = getClient(context);
    expect(first).toBeInstanceOf(DurableFunctionsClient);
    expect(second).toBe(first);

    const otherInput = input.durableClient();
    const otherContext = new InvocationContext({ options: { extraInputs: [otherInput] } });
    otherContext.extraInputs.set(
      otherInput,
      JSON.stringify({ ...CLIENT_CONFIG, taskHubName: "functions-taskhub-cache-other" }),
    );
    const other = getClient(otherContext);
    cachedClients.push(other);
    expect(other).not.toBe(first);
  });

  it("keeps the shared channel open for another invocation and later lookups after stop()", async () => {
    const clientInput = input.durableClient();
    const options = { extraInputs: [clientInput] };
    const contextA = new InvocationContext({ invocationId: "a", options });
    const contextB = new InvocationContext({ invocationId: "b", options });
    const config = { ...CLIENT_CONFIG, taskHubName: "functions-taskhub-shared" };
    contextA.extraInputs.set(clientInput, JSON.stringify(config));
    contextB.extraInputs.set(clientInput, config);

    const first = getClient(contextA);
    const second = getClient(contextB);
    cachedClients.push(first);
    expect(second).toBe(first);
    const channel = second["_stub"].getChannel();

    await first.stop();
    await first.stop();

    expect(channel.getConnectivityState(false)).not.toBe(connectivityState.SHUTDOWN);
    expect(second["_stub"].getChannel()).toBe(channel);
    expect(getClient(contextB)).toBe(second);
  });

  it("throws when no durable client input binding is registered", () => {
    const context = new InvocationContext({ options: { extraInputs: [] } });

    expect(() => getClient(context)).toThrow(/durable client input binding/i);
  });

  it("throws when the binding value is not a valid client input", () => {
    const clientInput = input.durableClient();
    const context = new InvocationContext({ options: { extraInputs: [clientInput] } });
    context.extraInputs.set(clientInput, 42);

    expect(() => getClient(context)).toThrow(/not a valid durable client input/i);
  });

  it("throws the friendly invalid-input error when the binding value is missing (undefined)", () => {
    // The binding is registered but the host provided no value (get() -> undefined). Validation must
    // run BEFORE any cache-key derivation so this surfaces the friendly error, not a JSON.stringify
    // TypeError from serializing undefined.
    const clientInput = input.durableClient();
    const context = new InvocationContext({ options: { extraInputs: [clientInput] } });

    expect(() => getClient(context)).toThrow(/not a valid durable client input/i);
  });

  it("leaves uncached and directly constructed clients under caller control", async () => {
    // A valid object config whose extra field cannot be JSON-serialized (BigInt). The constructor
    // ignores the unknown field, but the cache key cannot be derived, so getClient must fall back to
    // an uncached client rather than throwing at key derivation.
    const clientInput = input.durableClient();
    const context = new InvocationContext({ options: { extraInputs: [clientInput] } });
    context.extraInputs.set(clientInput, { ...CLIENT_CONFIG, taskHubName: "functions-taskhub-uncacheable", weird: 1n });

    const first = getClient(context);
    const second = getClient(context);
    const clients = [first, second, new DurableFunctionsClient(CLIENT_CONFIG)];
    jest.useFakeTimers();
    try {
      expect(first).toBeInstanceOf(DurableFunctionsClient);
      expect(second).not.toBe(first);

      const stopping = Promise.all(clients.map((client) => client.stop()));
      await jest.runAllTimersAsync();
      await stopping;
      for (const client of clients) {
        expect(client["_stub"].getChannel().getConnectivityState(false)).toBe(connectivityState.SHUTDOWN);
      }
    } finally {
      jest.useRealTimers();
    }
  });
});
