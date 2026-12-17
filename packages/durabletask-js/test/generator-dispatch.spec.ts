// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { OrchestrationStatus } from "../src/proto/orchestrator_service_pb";
import { OrchestrationContext } from "../src/task/context/orchestration-context";
import { Task } from "../src/task/task";
import { NoOpLogger } from "../src/types/logger.type";
import { TOrchestrator } from "../src/types/orchestrator.type";
import * as ph from "../src/utils/pb-helper.util";
import { OrchestrationExecutor } from "../src/worker/orchestration-executor";
import { Registry } from "../src/worker/registry";

describe("Orchestrator generator dispatch", () => {
  function createExecutor(orchestrator: TOrchestrator) {
    const registry = new Registry();
    registry.addNamedOrchestrator("order", orchestrator);
    return new OrchestrationExecutor(registry, new NoOpLogger());
  }

  function* order(ctx: OrchestrationContext): Generator<Task<unknown>, string, string> {
    const reservation = yield ctx.callActivity("reserve");
    return `reserved:${reservation}`;
  }

  it("schedules a synchronous generator's activity and resumes it with the result on replay", async () => {
    const start = ph.newExecutionStartedEvent("order", "instance");
    const initial = await createExecutor(order).execute("instance", [], [start]);
    expect(initial.actions).toHaveLength(1);
    const [action] = initial.actions;
    expect(action.getScheduletask()?.getName()).toBe("reserve");

    const replay = await createExecutor(order).execute(
      "instance",
      [start, ph.newTaskScheduledEvent(action.getId(), "reserve")],
      [ph.newTaskCompletedEvent(action.getId(), '"R1"')],
    );
    expect(replay.actions).toHaveLength(1);
    const completion = replay.actions[0].getCompleteorchestration();
    expect(completion?.getOrchestrationstatus()).toBe(OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completion?.getResult()?.getValue()).toBe('"reserved:R1"');
  });

  it("propagates an uncaught activity failure through a synchronous generator", async () => {
    const { actions } = await createExecutor(order).execute(
      "instance",
      [ph.newExecutionStartedEvent("order", "instance"), ph.newTaskScheduledEvent(1, "reserve")],
      [ph.newTaskFailedEvent(1, new Error("sold out"))],
    );
    expect(actions).toHaveLength(1);
    const completion = actions[0].getCompleteorchestration();
    expect(completion?.getOrchestrationstatus()).toBe(OrchestrationStatus.ORCHESTRATION_STATUS_FAILED);
    expect(completion?.getFailuredetails()?.getErrortype()).toBe("TaskFailedError");
    expect(completion?.getFailuredetails()?.getErrormessage()).toContain("sold out");
  });

  it.each([{ value: "done" }, { value: ["a", "b"] }])("returns $value as data, not a generator", async ({ value }) => {
    const { actions } = await createExecutor(() => value).execute(
      "instance",
      [],
      [ph.newExecutionStartedEvent("order", "instance")],
    );
    expect(actions).toHaveLength(1);
    const completion = actions[0].getCompleteorchestration();
    expect(completion?.getOrchestrationstatus()).toBe(OrchestrationStatus.ORCHESTRATION_STATUS_COMPLETED);
    expect(completion?.getResult()?.getValue()).toBe(JSON.stringify(value));
  });
});
