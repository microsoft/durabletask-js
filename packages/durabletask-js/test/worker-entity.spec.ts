// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { TaskHubGrpcWorker } from "../src/worker/task-hub-grpc-worker";
import { TaskEntity } from "../src/entities/task-entity";
import { ITaskEntity, EntityFactory } from "../src/entities/task-entity";
import { TaskEntityOperation } from "../src/entities/task-entity-operation";
import { PayloadStorageException, PayloadStore } from "../src/payloads/payload-store";
import * as pb from "../src/proto/orchestrator_service_pb";
import * as stubs from "../src/proto/orchestrator_service_grpc_pb";
import { NoOpLogger } from "../src/types/logger.type";
import { StringValue } from "google-protobuf/google/protobuf/wrappers_pb";

/**
 * Test entity for worker tests.
 */
class CounterEntity extends TaskEntity<number> {
  increment(): number {
    this.state++;
    return this.state;
  }

  protected initializeState(): number {
    return 0;
  }
}

const COMPLETION_TOKEN = "test-completion-token";

/**
 * Creates a mock gRPC stub that captures the EntityBatchResult passed to
 * completeEntityTask.
 */
function createMockStub(): {
  stub: stubs.TaskHubSidecarServiceClient;
  capturedResult: pb.EntityBatchResult | null;
} {
  let capturedResult: pb.EntityBatchResult | null = null;

  const stub = {
    completeEntityTask: jest.fn(
      (
        result: pb.EntityBatchResult,
        _metadata: unknown,
        callback: (err: null, res: pb.CompleteTaskResponse) => void,
      ) => {
        capturedResult = result;
        callback(null, new pb.CompleteTaskResponse());
      },
    ),
    abandonTaskEntityWorkItem: jest.fn(
      (
        _request: pb.AbandonEntityTaskRequest,
        _metadata: unknown,
        callback: (err: null, res: pb.AbandonEntityTaskResponse) => void,
      ) => callback(null, new pb.AbandonEntityTaskResponse()),
    ),
  } as unknown as stubs.TaskHubSidecarServiceClient;

  return {
    stub,
    get capturedResult() {
      return capturedResult;
    },
  };
}

/**
 * Creates a minimal EntityBatchRequest for testing.
 */
function createEntityBatchRequest(entityName: string, entityKey: string): pb.EntityBatchRequest {
  const req = new pb.EntityBatchRequest();
  req.setInstanceid(`@${entityName}@${entityKey}`);

  const opRequest = new pb.OperationRequest();
  opRequest.setOperation("increment");
  opRequest.setRequestid("req-1");
  req.setOperationsList([opRequest]);

  return req;
}

/**
 * Creates a minimal EntityRequest (V2) for testing.
 */
function createEntityRequestV2(entityName: string, entityKey: string): pb.EntityRequest {
  const req = new pb.EntityRequest();
  req.setInstanceid(`@${entityName}@${entityKey}`);

  const historyEvent = new pb.HistoryEvent();
  const signaled = new pb.EntityOperationSignaledEvent();
  signaled.setOperation("increment");
  signaled.setRequestid("req-1");
  historyEvent.setEntityoperationsignaled(signaled);
  req.setOperationrequestsList([historyEvent]);

  return req;
}


describe("TaskHubGrpcWorker", () => {
  describe("Entity Registration", () => {
    describe("addEntity", () => {
      it("should register an entity factory", () => {
        // Arrange
        const worker = new TaskHubGrpcWorker("localhost:4001");

        function myCounter(): ITaskEntity {
          return new CounterEntity();
        }

        // Act
        const name = worker.addEntity(myCounter);

        // Assert
        expect(name).toBe("mycounter"); // Normalized to lowercase
      });

      it("should throw if worker is running", async () => {
        // Arrange
        const worker = new TaskHubGrpcWorker("localhost:4001");
        (worker as any)._isRunning = true; // Simulate running state

        function myCounter(): ITaskEntity {
          return new CounterEntity();
        }

        // Act & Assert
        expect(() => worker.addEntity(myCounter)).toThrow("Cannot add entity while worker is running.");
      });

      it("should register multiple entities", () => {
        // Arrange
        const worker = new TaskHubGrpcWorker("localhost:4001");

        function counter(): ITaskEntity {
          return new CounterEntity();
        }

        function greeter(): ITaskEntity {
          return {
            run: (op: TaskEntityOperation) => `Hello, ${op.name}!`,
          };
        }

        // Act
        const name1 = worker.addEntity(counter);
        const name2 = worker.addEntity(greeter);

        // Assert
        expect(name1).toBe("counter");
        expect(name2).toBe("greeter");
      });
    });

    describe("addNamedEntity", () => {
      it("should register an entity with explicit name", () => {
        // Arrange
        const worker = new TaskHubGrpcWorker("localhost:4001");
        const factory: EntityFactory = () => new CounterEntity();

        // Act
        const name = worker.addNamedEntity("MyCounter", factory);

        // Assert
        expect(name).toBe("mycounter"); // Normalized to lowercase
      });

      it("should throw if worker is running", () => {
        // Arrange
        const worker = new TaskHubGrpcWorker("localhost:4001");
        (worker as any)._isRunning = true; // Simulate running state
        const factory: EntityFactory = () => new CounterEntity();

        // Act & Assert
        expect(() => worker.addNamedEntity("MyCounter", factory)).toThrow(
          "Cannot add entity while worker is running.",
        );
      });

      it("should throw for duplicate entity names", () => {
        // Arrange
        const worker = new TaskHubGrpcWorker("localhost:4001");
        const factory1: EntityFactory = () => new CounterEntity();
        const factory2: EntityFactory = () => new CounterEntity();

        // Act
        worker.addNamedEntity("counter", factory1);

        // Assert
        expect(() => worker.addNamedEntity("Counter", factory2)).toThrow(
          "An entity named 'Counter' already exists.",
        );
      });
    });
  });

  describe("Registration coexistence", () => {
    it("should allow registering entities alongside orchestrators and activities", () => {
      // Arrange
      const worker = new TaskHubGrpcWorker("localhost:4001");

      // eslint-disable-next-line require-yield
      const orchestrator = function* testOrchestrator(): any {
        return "done";
      };

      const activity = function testActivity(): string {
        return "result";
      };

      function testEntity(): ITaskEntity {
        return new CounterEntity();
      }

      // Act - should not throw
      worker.addOrchestrator(orchestrator);
      worker.addActivity(activity);
      worker.addEntity(testEntity);

      // Assert - no exceptions thrown, registration successful
      expect(true).toBe(true);
    });
  });

  describe("Entity Execution Tracking", () => {
    it("should track V1 entity execution in _pendingWorkItems", async () => {
      // Arrange
      const worker = new TaskHubGrpcWorker({ logger: new NoOpLogger() });
      const factory: EntityFactory = () => new CounterEntity();
      worker.addNamedEntity("counter", factory);

      const mockStub = createMockStub();
      const req = createEntityBatchRequest("counter", "key1");

      // Act - call _executeEntity via the wrapper (which tracks the work item)
      (worker as any)._executeEntity(req, COMPLETION_TOKEN, mockStub.stub);

      // Assert - the promise should be tracked while executing
      const pendingWorkItems: Set<Promise<void>> = (worker as any)._pendingWorkItems;
      expect(pendingWorkItems.size).toBe(1);

      // Wait for completion
      await Promise.all(pendingWorkItems);

      // After completion, it should be removed
      expect(pendingWorkItems.size).toBe(0);
    });

    it("should remove V1 entity execution from _pendingWorkItems after completion", async () => {
      // Arrange
      const worker = new TaskHubGrpcWorker({ logger: new NoOpLogger() });
      const factory: EntityFactory = () => new CounterEntity();
      worker.addNamedEntity("counter", factory);

      const mockStub = createMockStub();
      const req = createEntityBatchRequest("counter", "key1");

      // Act
      (worker as any)._executeEntity(req, COMPLETION_TOKEN, mockStub.stub);

      const pendingWorkItems: Set<Promise<void>> = (worker as any)._pendingWorkItems;

      // Wait for completion
      await Promise.all(pendingWorkItems);

      // Assert - should have been cleaned up
      expect(pendingWorkItems.size).toBe(0);
      expect(mockStub.capturedResult).not.toBeNull();
      expect(mockStub.capturedResult!.getCompletiontoken()).toBe(COMPLETION_TOKEN);
    });

    it("should track V2 entity execution in _pendingWorkItems", async () => {
      // Arrange
      const worker = new TaskHubGrpcWorker({ logger: new NoOpLogger() });
      const factory: EntityFactory = () => new CounterEntity();
      worker.addNamedEntity("counter", factory);

      const mockStub = createMockStub();
      const req = createEntityRequestV2("counter", "key1");

      // Act - call _executeEntityV2 via the wrapper (which tracks the work item)
      (worker as any)._executeEntityV2(req, COMPLETION_TOKEN, mockStub.stub);

      // Assert - the promise should be tracked while executing
      const pendingWorkItems: Set<Promise<void>> = (worker as any)._pendingWorkItems;
      expect(pendingWorkItems.size).toBe(1);

      // Wait for completion
      await Promise.all(pendingWorkItems);

      // After completion, it should be removed
      expect(pendingWorkItems.size).toBe(0);
    });

    it("should remove V1 entity execution from _pendingWorkItems even when entity is not found", async () => {
      // Arrange
      const worker = new TaskHubGrpcWorker({ logger: new NoOpLogger() });
      // Do NOT register any entity — the entity lookup will fail

      const mockStub = createMockStub();
      const req = createEntityBatchRequest("nonexistent", "key1");

      // Act
      (worker as any)._executeEntity(req, COMPLETION_TOKEN, mockStub.stub);

      const pendingWorkItems: Set<Promise<void>> = (worker as any)._pendingWorkItems;
      expect(pendingWorkItems.size).toBe(1);

      // Wait for completion
      await Promise.all(pendingWorkItems);

      // Assert - should be cleaned up even on error path
      expect(pendingWorkItems.size).toBe(0);
      expect(mockStub.capturedResult).not.toBeNull();
    });

    it("should track multiple concurrent entity executions in _pendingWorkItems", async () => {
      // Arrange
      const worker = new TaskHubGrpcWorker({ logger: new NoOpLogger() });
      const factory: EntityFactory = () => new CounterEntity();
      worker.addNamedEntity("counter", factory);

      const mockStub1 = createMockStub();
      const mockStub2 = createMockStub();
      const req1 = createEntityBatchRequest("counter", "key1");
      const req2 = createEntityBatchRequest("counter", "key2");

      // Act - fire two concurrent entity executions
      (worker as any)._executeEntity(req1, "token-1", mockStub1.stub);
      (worker as any)._executeEntity(req2, "token-2", mockStub2.stub);

      // Assert - both should be tracked
      const pendingWorkItems: Set<Promise<void>> = (worker as any)._pendingWorkItems;
      expect(pendingWorkItems.size).toBe(2);

      // Wait for all to complete
      await Promise.all(pendingWorkItems);

      // Both should be cleaned up
      expect(pendingWorkItems.size).toBe(0);
    });
  });

  describe("Entity payload failures", () => {
    class Store extends PayloadStore {
      upload = jest.fn(async () => "payload:uploaded");
      download = jest.fn(async () => "1");
      isKnownPayloadToken(value: string): boolean {
        return value.startsWith("payload:");
      }
    }

    function setup() {
      const store = new Store();
      const worker = new TaskHubGrpcWorker({
        logger: new NoOpLogger(),
        payloads: { store, thresholdBytes: 1, maxPayloadBytes: 64 },
      });
      return { worker, store, sidecar: createMockStub() };
    }

    function called(name: string) {
      return new pb.HistoryEvent().setEntityoperationcalled(
        new pb.EntityOperationCalledEvent()
          .setOperation(name)
          .setRequestid(name)
          .setParentinstanceid(new StringValue().setValue("caller"))
          .setParentexecutionid(new StringValue().setValue("execution")),
      );
    }

    it.each(["state", "result", "signal", "orchestration"])(
      "rolls back a V2 batch with an oversized %s and preserves operation correlation",
      async (field) => {
        const { worker, store, sidecar } = setup();
        const large = "x".repeat(128);
        const run = jest.fn(({ name, state, context }: TaskEntityOperation) => {
          if (name === "fail") throw new RangeError("operation failed");
          const count = state.getState<number>()! + 1;
          state.setState(name === "large" && field === "state" ? large : count);
          if (name === "increment") return count;
          context.signalEntity(context.id, "notify", field === "signal" ? large : count);
          context.scheduleNewOrchestration("flow", field === "orchestration" ? large : count, { instanceId: "child" });
          return field === "result" ? large : count;
        });
        worker.addNamedEntity("counter", () => ({ run }));
        const request = createEntityRequestV2("counter", "key").setEntitystate(
          new StringValue().setValue("payload:prior"),
        );
        request.addOperationrequests(called("large"));
        request.addOperationrequests(called("fail"));

        await worker["_executeEntityV2"](request, COMPLETION_TOKEN, sidecar.stub);

        expect(run).toHaveBeenCalledTimes(3);
        expect(store.download).toHaveBeenCalledTimes(1);
        expect(store.upload).not.toHaveBeenCalled();
        expect(sidecar.stub.abandonTaskEntityWorkItem).not.toHaveBeenCalled();
        expect(sidecar.stub.completeEntityTask).toHaveBeenCalledTimes(1);
        const response = sidecar.capturedResult!;
        expect(response.getCompletiontoken()).toBe(COMPLETION_TOKEN);
        expect(response.getEntitystate()?.getValue()).toBe("payload:prior");
        expect(response.getActionsList()).toHaveLength(0);
        expect(response.hasFailuredetails()).toBe(false);
        const results = response.getResultsList();
        expect(results).toHaveLength(3);
        for (const result of results.slice(0, 2)) {
          expect(result.hasSuccess()).toBe(false);
          const failure = result.getFailure()!;
          expect(failure.hasStarttimeutc()).toBe(true);
          expect(failure.hasEndtimeutc()).toBe(true);
          expect(failure.getFailuredetails()?.getErrortype()).toBe("PayloadStorageException");
          expect(failure.getFailuredetails()?.getIsnonretriable()).toBe(true);
        }
        const existing = results[2].getFailure()!.getFailuredetails()!;
        expect(existing.getErrortype()).toBe("RangeError");
        expect(existing.getErrormessage()).toBe("operation failed");
        expect(existing.getIsnonretriable()).toBe(false);
        const infos = response.getOperationinfosList();
        expect(infos.map((info) => info.getRequestid())).toEqual(["req-1", "large", "fail"]);
        expect(infos[0].hasResponsedestination()).toBe(false);
        for (const info of infos.slice(1)) {
          expect(info.getResponsedestination()?.getInstanceid()).toBe("caller");
          expect(info.getResponsedestination()?.getExecutionid()?.getValue()).toBe("execution");
        }
      },
    );

    it("discards partially uploaded V1 state and results after a permanent store failure", async () => {
      const { worker, store, sidecar } = setup();
      worker.addNamedEntity("counter", () => new CounterEntity());
      const request = createEntityBatchRequest("counter", "key");
      request.addOperations(new pb.OperationRequest().setOperation("increment").setRequestid("req-2"));
      store.upload
        .mockResolvedValueOnce("payload:new-state")
        .mockResolvedValueOnce("payload:first-result")
        .mockRejectedValueOnce(Object.assign(new Error("upload denied"), { statusCode: 403 }));

      await worker["_executeEntity"](request, COMPLETION_TOKEN, sidecar.stub);

      expect(store.upload).toHaveBeenCalledTimes(3);
      expect(sidecar.stub.abandonTaskEntityWorkItem).not.toHaveBeenCalled();
      expect(sidecar.stub.completeEntityTask).toHaveBeenCalledTimes(1);
      const response = sidecar.capturedResult!;
      expect(response.getCompletiontoken()).toBe(COMPLETION_TOKEN);
      expect(response.hasEntitystate()).toBe(false);
      expect(response.hasFailuredetails()).toBe(false);
      expect(response.getOperationinfosList()).toHaveLength(0);
      expect(response.getResultsList()).toHaveLength(2);
      for (const result of response.getResultsList()) {
        expect(result.hasSuccess()).toBe(false);
        const details = result.getFailure()!.getFailuredetails()!;
        expect(details.getErrormessage()).toBe("upload denied");
        expect(details.getIsnonretriable()).toBe(true);
        expect(details.hasStacktrace()).toBe(false);
      }
    });

    it("keeps V2 rejections correlated when the unchanged state cannot be uploaded", async () => {
      const { worker, store, sidecar } = setup();
      const request = new pb.EntityRequest()
        .setInstanceid("invalid")
        .setEntitystate(new StringValue().setValue("payload:prior"))
        .setOperationrequestsList([called("call")]);
      store.upload.mockRejectedValueOnce(new PayloadStorageException("upload failed"));

      await worker["_executeEntityV2"](request, COMPLETION_TOKEN, sidecar.stub);

      const response = sidecar.capturedResult!;
      expect(response.getEntitystate()?.getValue()).toBe("payload:prior");
      expect(response.getResultsList()[0].getFailure()?.getFailuredetails()?.getErrortype()).toBe("EntityTaskNotFound");
      const info = response.getOperationinfosList()[0];
      expect(info?.getRequestid()).toBe("call");
      expect(info.getResponsedestination()?.getInstanceid()).toBe("caller");
    });

    it("does not turn a failed input download into a terminal operation failure", async () => {
      const { worker, store, sidecar } = setup();
      const request = createEntityBatchRequest("counter", "key").setEntitystate(
        new StringValue().setValue("payload:prior"),
      );
      store.download.mockRejectedValueOnce(new PayloadStorageException("missing state"));

      await worker["_executeEntity"](request, COMPLETION_TOKEN, sidecar.stub);

      expect(sidecar.stub.completeEntityTask).not.toHaveBeenCalled();
      expect(sidecar.stub.abandonTaskEntityWorkItem).toHaveBeenCalledTimes(1);
    });

    it("does not complete or abandon a canceled upload even if the reason looks permanent", async () => {
      const { worker, store, sidecar } = setup();
      worker.addNamedEntity("counter", () => new CounterEntity());
      const controller = new AbortController();
      worker["_abortController"] = controller;
      store.upload.mockImplementationOnce(async () => {
        controller.abort(new PayloadStorageException("stopped"));
        throw controller.signal.reason;
      });

      const request = createEntityRequestV2("counter", "key");
      await expect(worker["_executeEntityV2"](request, COMPLETION_TOKEN, sidecar.stub)).resolves.toBe("notSent");
      expect(sidecar.stub.completeEntityTask).not.toHaveBeenCalled();
      expect(sidecar.stub.abandonTaskEntityWorkItem).not.toHaveBeenCalled();
    });
  });

  describe("V2 Entity operationInfos handling", () => {
    it("should include operationInfos matching result count on successful V2 execution", async () => {
      // Arrange
      const worker = new TaskHubGrpcWorker({ logger: new NoOpLogger() });
      const factory: EntityFactory = () => new CounterEntity();
      worker.addNamedEntity("counter", factory);

      const mockStub = createMockStub();
      const req = createEntityRequestV2("counter", "key1");

      // Act
      (worker as any)._executeEntityV2(req, COMPLETION_TOKEN, mockStub.stub);
      const pendingWorkItems: Set<Promise<void>> = (worker as any)._pendingWorkItems;
      await Promise.all(pendingWorkItems);

      // Assert - one result per operation, so one operationInfo should be included
      const result = mockStub.capturedResult!;
      expect(result.getResultsList().length).toBe(1);
      expect(result.getOperationinfosList().length).toBe(1);
      expect(result.getOperationinfosList()[0].getRequestid()).toBe("req-1");
    });

    it("should include zero operationInfos when framework error produces zero results", async () => {
      // Arrange - register an entity whose factory throws a framework-level error
      const worker = new TaskHubGrpcWorker({ logger: new NoOpLogger() });
      const throwingFactory: EntityFactory = () => {
        throw new Error("factory explosion");
      };
      worker.addNamedEntity("broken", throwingFactory);

      const mockStub = createMockStub();
      const req = createEntityRequestV2("broken", "key1");

      // Act
      (worker as any)._executeEntityV2(req, COMPLETION_TOKEN, mockStub.stub);
      const pendingWorkItems: Set<Promise<void>> = (worker as any)._pendingWorkItems;
      await Promise.all(pendingWorkItems);

      // Assert - framework error: zero results AND zero operationInfos
      const result = mockStub.capturedResult!;
      expect(result.getResultsList().length).toBe(0);
      expect(result.getOperationinfosList().length).toBe(0);
      expect(result.getFailuredetails()).toBeDefined();
      expect(result.getFailuredetails()!.getErrormessage()).toBe("factory explosion");
    });

    it("should include operationInfos for all results when entity is not found via V2", async () => {
      // Arrange - no entity registered for the name in the request
      const worker = new TaskHubGrpcWorker({ logger: new NoOpLogger() });

      const mockStub = createMockStub();
      const req = createEntityRequestV2("nonexistent", "key1");

      // Act
      (worker as any)._executeEntityV2(req, COMPLETION_TOKEN, mockStub.stub);
      const pendingWorkItems: Set<Promise<void>> = (worker as any)._pendingWorkItems;
      await Promise.all(pendingWorkItems);

      // Assert - not-found path creates one error result per operation, so operationInfos should match
      const result = mockStub.capturedResult!;
      expect(result.getResultsList().length).toBe(1);
      expect(result.getOperationinfosList().length).toBe(1);
    });

    it("should include operationInfos for multiple operations on successful V2 execution", async () => {
      // Arrange
      const worker = new TaskHubGrpcWorker({ logger: new NoOpLogger() });
      const factory: EntityFactory = () => new CounterEntity();
      worker.addNamedEntity("counter", factory);

      const mockStub = createMockStub();

      // Create a V2 request with multiple operations
      const req = new pb.EntityRequest();
      req.setInstanceid("@counter@key1");

      const event1 = new pb.HistoryEvent();
      const signaled1 = new pb.EntityOperationSignaledEvent();
      signaled1.setOperation("increment");
      signaled1.setRequestid("req-1");
      event1.setEntityoperationsignaled(signaled1);

      const event2 = new pb.HistoryEvent();
      const signaled2 = new pb.EntityOperationSignaledEvent();
      signaled2.setOperation("increment");
      signaled2.setRequestid("req-2");
      event2.setEntityoperationsignaled(signaled2);

      req.setOperationrequestsList([event1, event2]);

      // Act
      (worker as any)._executeEntityV2(req, COMPLETION_TOKEN, mockStub.stub);
      const pendingWorkItems: Set<Promise<void>> = (worker as any)._pendingWorkItems;
      await Promise.all(pendingWorkItems);

      // Assert - two results, two operationInfos
      const result = mockStub.capturedResult!;
      expect(result.getResultsList().length).toBe(2);
      expect(result.getOperationinfosList().length).toBe(2);
      expect(result.getOperationinfosList()[0].getRequestid()).toBe("req-1");
      expect(result.getOperationinfosList()[1].getRequestid()).toBe("req-2");
    });

    it("should include operationInfos matching result count when entity run() throws on V2 execution", async () => {
      const worker = new TaskHubGrpcWorker({ logger: new NoOpLogger() });

      class ThrowingEntity implements ITaskEntity {
        run(): never {
          throw new Error("run explosion");
        }
      }
      const factory: EntityFactory = () => new ThrowingEntity();
      worker.addNamedEntity("thrower", factory);

      const mockStub = createMockStub();
      const req = createEntityRequestV2("thrower", "key1");

      // Act
      (worker as any)._executeEntityV2(req, COMPLETION_TOKEN, mockStub.stub);
      const pendingWorkItems: Set<Promise<void>> = (worker as any)._pendingWorkItems;
      await Promise.all(pendingWorkItems);

      // Assert - the entity shim catches per-operation errors and creates per-operation
      // failure results, so this should NOT be a framework-level error.
      // The entity executor handles operation-level errors internally,
      // so we expect one result (failure) and one operationInfo.
      const result = mockStub.capturedResult!;
      expect(result.getResultsList().length).toBe(1);
      expect(result.getOperationinfosList().length).toBe(1);
    });
  });
});
