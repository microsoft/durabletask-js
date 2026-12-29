// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { ActivityContext } from "../src/task/context/activity-context";
import { TActivity } from "../src/types/activity.type";
import { Logger, NoOpLogger, StructuredLogger } from "../src/types/logger.type";
import { ActivityExecutor } from "../src/worker/activity-executor";
import { ActivityNotRegisteredError } from "../src/worker/exception/activity-not-registered-error";
import { Registry } from "../src/worker/registry";

// Use NoOpLogger to suppress log output during tests
const testLogger = new NoOpLogger();

// const TEST_LOGGER = shared.get_logger();
const TEST_INSTANCE_ID = "abc123";
const TEST_TASK_ID = 42;

describe("Activity Context", () => {
  it("keeps the two-argument constructor compatible with empty metadata", () => {
    const ctx = new ActivityContext(TEST_INSTANCE_ID, TEST_TASK_ID);
    expect(ctx).toMatchObject({
      orchestrationId: TEST_INSTANCE_ID,
      taskId: TEST_TASK_ID,
      name: "",
      version: "",
    });
  });

  it("normalizes a null version supplied by JavaScript callers", () => {
    const ctx = Reflect.construct(ActivityContext, [TEST_INSTANCE_ID, TEST_TASK_ID, "LogicalActivity", null]);
    expect(ctx).toMatchObject({
      orchestrationId: TEST_INSTANCE_ID,
      taskId: TEST_TASK_ID,
      name: "LogicalActivity",
      version: "",
    });
  });
});

describe("Activity Executor", () => {
  it.each([
    ["exact version", "2.0.0", "2.0.0"],
    ["case-insensitive lookup", "2.0.0-rc", "2.0.0-RC"],
    ["unversioned registration fallback", undefined, "2.0.0"],
    ["missing version", undefined, undefined],
    ["explicit empty version", undefined, ""],
  ])("populates request metadata for %s", async (_scenario, registrationVersion, requestVersion) => {
    let actualContext: ActivityContext | undefined;
    function implementation(ctx: ActivityContext) {
      actualContext = ctx;
      return "done";
    }
    const registry = new Registry();
    registry.addNamedActivity("LogicalActivity", implementation, registrationVersion);
    const executor = new ActivityExecutor(registry, testLogger);

    await expect(
      executor.execute(TEST_INSTANCE_ID, "LogicalActivity", TEST_TASK_ID, undefined, requestVersion),
    ).resolves.toBe('"done"');
    expect(actualContext).toMatchObject({
      orchestrationId: TEST_INSTANCE_ID,
      taskId: TEST_TASK_ID,
      name: "LogicalActivity",
      version: requestVersion ?? "",
    });
  });

  it("should validates activity function input population", async () => {
    const testActivity = (ctx: ActivityContext, testInput: any) => {
      // return all activity inputs back as the output
      return [testInput, ctx.orchestrationId, ctx.taskId];
    };

    const activityInput = "Hello, 世界!";
    const [executor, name] = getActivityExecutor(testActivity);
    const result = await executor.execute(TEST_INSTANCE_ID, name, TEST_TASK_ID, JSON.stringify(activityInput));
    expect(result).not.toBeNull();

    const [resultInput, resultOrchestrationId, resultTaskId] = JSON.parse(result ?? "[]");

    expect(activityInput).toEqual(resultInput);
    expect(TEST_INSTANCE_ID).toEqual(resultOrchestrationId);
    expect(TEST_TASK_ID).toEqual(resultTaskId);
  });

  it("serializes the fulfilled value of an activity thenable", async () => {
    const testActivity = () => ({
      then: (resolve: (value: string) => void) => resolve("done"),
    });
    const [executor, name] = getActivityExecutor(testActivity);

    await expect(executor.execute(TEST_INSTANCE_ID, name, TEST_TASK_ID)).resolves.toBe('"done"');
  });

  it("logs and rethrows an activity thenable's rejection", async () => {
    const error = new Error("activity rejected");
    const testActivity = () => ({
      then: (_resolve: () => void, reject: (reason: Error) => void) => reject(error),
    });
    const logger = createSpyLogger();
    const [executor, name] = getActivityExecutor(testActivity, logger);

    await expect(executor.execute(TEST_INSTANCE_ID, name, TEST_TASK_ID)).rejects.toBe(error);
    expect(logger.logEvent).toHaveBeenCalledWith(
      "error",
      expect.objectContaining({ eventId: 605 }),
      expect.stringContaining(name),
    );
  });

  it("It should raise a worker.ActivityNotRegisteredError exception when attempting to execute an unregistered activity", async () => {
    const testActivity = (_: ActivityContext) => {
      return;
    };

    const [executor, _] = getActivityExecutor(testActivity);

    let caughtException: Error | null = null;

    try {
      await executor.execute(TEST_INSTANCE_ID, "Bogus", TEST_TASK_ID, undefined);
    } catch (ex: any) {
      caughtException = ex;
    }

    expect(caughtException?.constructor?.name).toEqual(ActivityNotRegisteredError.name);
    expect(caughtException).not.toBeNull();
    expect(caughtException?.message).toMatch(/Bogus/);
  });

  it("should throw and log activityFailed (EventId 605) when input is malformed JSON", async () => {
    const testActivity = (_: ActivityContext, input: any) => {
      return input;
    };

    const loggerSpy = createSpyLogger();
    const [executor, name] = getActivityExecutor(testActivity, loggerSpy);

    const malformedJson = "{not valid json";

    await expect(executor.execute(TEST_INSTANCE_ID, name, TEST_TASK_ID, malformedJson))
      .rejects.toThrow(SyntaxError);

    // Verify the activityFailed structured log (EventId 605) was emitted with
    // the correct event ID and activity context properties.
    expect(loggerSpy.logEvent).toHaveBeenCalledWith(
      "error",
      expect.objectContaining({
        eventId: 605,
        properties: expect.objectContaining({ instanceId: TEST_INSTANCE_ID, name }),
      }),
      expect.stringContaining(name),
    );
  });

  it("should handle undefined input without error", async () => {
    const testActivity = (_: ActivityContext, input: any) => {
      return input;
    };

    const [executor, name] = getActivityExecutor(testActivity);
    const result = await executor.execute(TEST_INSTANCE_ID, name, TEST_TASK_ID, undefined);
    expect(result).toBeUndefined();
  });

  it("should handle empty string input without error", async () => {
    const testActivity = (_: ActivityContext, input: any) => {
      return input;
    };

    const [executor, name] = getActivityExecutor(testActivity);
    const result = await executor.execute(TEST_INSTANCE_ID, name, TEST_TASK_ID, "");
    expect(result).toBeUndefined();
  });
});

// Activity = Callable[[ActivityContext, TInput], TOutput]
function getActivityExecutor(fn: TActivity<any, any>, logger?: Logger): [ActivityExecutor, string] {
  const registry = new Registry();
  const name = registry.addActivity(fn);
  const executor = new ActivityExecutor(registry, logger ?? testLogger);
  return [executor, name];
}

function createSpyLogger(): jest.Mocked<StructuredLogger> {
  return {
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
    logEvent: jest.fn(),
  };
}
