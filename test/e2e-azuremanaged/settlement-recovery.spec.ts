// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as grpc from "@grpc/grpc-js";
import { ProtoOrchestrationStatus, TOrchestrator } from "@microsoft/durabletask-js";
import { createAzureManagedClient, createAzureManagedWorkerBuilder } from "@microsoft/durabletask-js-azuremanaged";
import { ActivityResponse } from "../../packages/durabletask-js/src/proto/orchestrator_service_pb";

it("DTS releases an unsettled activity on disconnect and fences its old completion token", async () => {
  const connection = process.env.DTS_CONNECTION_STRING;
  const endpoint = process.env.ENDPOINT || "http://localhost:8080";
  const hub = process.env.TASKHUB || "default";
  const client = connection ? createAzureManagedClient(connection) : createAzureManagedClient(endpoint, hub, null);
  const builder = connection
    ? createAzureManagedWorkerBuilder(connection)
    : createAzureManagedWorkerBuilder(endpoint, hub, null);
  const worker = builder.useWorkItemFilters().build();
  let firstResponse: ActivityResponse | undefined;
  let executions = 0;
  const activity = async function settlementRecoveryActivity() {
    if (++executions === 1) return "stale";

    // Send the original completion while the redelivered activity is still outstanding.
    // An OK that ignores it is also safe; only the fresh result may advance the orchestration.
    if (!firstResponse) throw new Error("Missing first activity response");
    const metadata = await worker["_getMetadata"]();
    const stale = firstResponse;
    await new Promise<void>((resolve, reject) => {
      worker["_stub"]!.completeActivityTask(stale, metadata, { deadline: Date.now() + 10000 }, (err) => {
        if (err && err.code !== grpc.status.NOT_FOUND && err.code !== grpc.status.FAILED_PRECONDITION) reject(err);
        else resolve();
      });
    });
    return "fresh";
  };
  const flow: TOrchestrator = async function* settlementRecoveryFlow(ctx) {
    const result: string = yield ctx.callActivity(activity);
    return result;
  };
  worker.addActivity(activity);
  worker.addOrchestrator(flow);
  try {
    await worker.start();
    const stub = worker["_stub"]!;
    let originalStream = worker["_responseStream"];
    const complete = jest.spyOn(stub, "completeActivityTask").mockImplementationOnce((response) => {
      firstResponse = response;
      originalStream = worker["_responseStream"];
      throw new Error("Injected completion failure before send");
    });
    const abandon = jest.spyOn(stub, "abandonTaskActivityWorkItem").mockImplementationOnce(() => {
      throw new Error("Injected abandonment failure before send");
    });

    const id = await client.scheduleNewOrchestration(flow);
    const state = await client.waitForOrchestrationCompletion(id, true, 60);
    expect(state?.failureDetails).toBeUndefined();
    expect(state?.runtimeStatus).toBe(ProtoOrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(state?.serializedOutput).toBe(JSON.stringify("fresh"));
    expect(executions).toBe(2);
    expect(originalStream).not.toBeNull();
    expect(worker["_responseStream"]).not.toBe(originalStream);
    const tokens = complete.mock.calls.map(([response]) => response.getCompletiontoken());
    expect(tokens).toHaveLength(3);
    expect(tokens[0]).toBeTruthy();
    expect(tokens[1]).toBe(tokens[0]);
    expect(tokens[2]).toBeTruthy();
    expect(tokens[2]).not.toBe(tokens[0]);
    expect(abandon.mock.calls.map(([request]) => request.getCompletiontoken())).toEqual([tokens[0]]);
  } finally {
    try {
      if (worker["_isRunning"]) await worker.stop();
    } finally {
      await client.stop();
    }
  }
}, 90000);
