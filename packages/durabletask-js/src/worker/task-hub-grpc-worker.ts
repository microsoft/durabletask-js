// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { resolveMaximumTimerInterval } from "./timer-interval";
import * as pb from "../proto/orchestrator_service_pb";
import * as stubs from "../proto/orchestrator_service_grpc_pb";
import * as grpc from "@grpc/grpc-js";
import { Registry } from "./registry";
import { TActivity } from "../types/activity.type";
import { TInput } from "../types/input.type";
import { TOrchestrator } from "../types/orchestrator.type";
import { TOutput } from "../types/output.type";
import { GrpcClient } from "../client/client-grpc";
import { Empty } from "google-protobuf/google/protobuf/empty_pb";
import { Value } from "google-protobuf/google/protobuf/struct_pb";
import * as pbh from "../utils/pb-helper.util";
import { callWithMetadata, MetadataGenerator } from "../utils/grpc-helper.util";
import { OrchestrationExecutor } from "./orchestration-executor";
import { ActivityExecutor } from "./activity-executor";
import { TaskEntityShim } from "./entity-executor";
import { EntityInstanceId } from "../entities/entity-instance-id";
import { EntityFactory } from "../entities/task-entity";
import { StringValue } from "google-protobuf/google/protobuf/wrappers_pb";
import { toErrorMessage } from "../utils/error.util";
import { Logger, ConsoleLogger } from "../types/logger.type";
import { ExponentialBackoff, sleep, withTimeout } from "../utils/backoff.util";
import { VersioningOptions, VersionMatchStrategy, VersionFailureStrategy } from "./versioning-options";
import { WorkItemFilters, generateWorkItemFiltersFromRegistry, toGrpcWorkItemFilters } from "./work-item-filters";
import { compareVersions } from "../utils/versioning.util";
import { PayloadStorageOptions } from "../payloads/payload-store";
import { isPermanentStorageFailure, PayloadProcessor } from "../payloads/payload-processor";
import { readPayloadHistory, PayloadHydrationError } from "../payloads/history-stream";
import { registerPayloadPurge, withPayloadPurgeFilters, isPayloadPurgeTask } from "../payloads/purge-worker";
import { withCookieJar } from "../utils/cookie-jar";
import * as WorkerLogs from "./logs";
import { ConcurrencyOptions, ResolvedConcurrencyOptions, resolveConcurrencyOptions } from "./concurrency-options";
import {
  DurableTaskAttributes,
  startSpanForOrchestrationExecution,
  startSpanForTaskExecution,
  processActionsForTracing,
  createOrchestrationTraceContextPb,
  setOrchestrationStatusFromActions,
  processNewEventsForTracing,
  setSpanError,
  setSpanOk,
  endSpan,
  getOtelApi,
} from "../tracing";

/** Default timeout in milliseconds for graceful shutdown. */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30000;
/** Default maximum silence between work-item stream messages. */
const DEFAULT_SILENT_DISCONNECT_TIMEOUT_MS = 120000;
const DEFAULT_CHANNEL_RECREATE_FAILURE_THRESHOLD = 5;
const DEFERRED_STUB_CLOSE_DELAY_MS = 30000;
const MAX_TIMER_DELAY_MS = 2_147_483_646;
const MAX_PROTOCOL_CONCURRENCY = 2_147_483_647;
const HELLO_TIMEOUT_MS = 30000;
const SETTLEMENT_DRAIN_TIMEOUT_MS = 30000;

type WorkItemStreamResult = {
  outcome: "shutdown" | "silentDisconnect" | "gracefulDrain" | "abandonmentUnconfirmed";
  firstMessageObserved: boolean;
};

type SettlementResult = "settled" | "completionFailed" | "abandonmentUnconfirmed" | "notSent";

class HistoryReadError extends Error {
  constructor(cause: unknown) {
    super(`Failed to read orchestration history: ${toErrorMessage(cause)}`, { cause });
    this.name = "HistoryReadError";
  }
}

/**
 * Options for creating a TaskHubGrpcWorker.
 */
export interface TaskHubGrpcWorkerOptions {
  /** Optional externalized payload storage. Disabled by default. */
  payloads?: PayloadStorageOptions;
  /**
   * Maximum backend timer segment in milliseconds. Defaults to three days, like Python.
   * null, zero, or negative values disable segmentation. Must be finite; positive
   * fractions are rounded up to whole milliseconds (Date precision).
   * This does not limit total timer duration. Do not change it for in-flight instances.
   */
  maximumTimerIntervalMs?: number | null;
  /** The host address to connect to. Defaults to "localhost:4001". */
  hostAddress?: string;
  /** gRPC channel options. */
  options?: grpc.ChannelOptions;
  /** Whether to use TLS. Defaults to false. */
  useTLS?: boolean;
  /** Optional pre-configured channel credentials. If provided, useTLS is ignored. */
  credentials?: grpc.ChannelCredentials;
  /** Optional function to generate per-call metadata (for taskhub, auth tokens, etc.). */
  metadataGenerator?: MetadataGenerator;
  /** Optional logger instance. Defaults to ConsoleLogger. */
  logger?: Logger;
  /** Optional timeout in milliseconds for graceful shutdown. Defaults to 30000. */
  shutdownTimeoutMs?: number;
  /**
   * Maximum time in milliseconds between work-item stream messages before reconnecting.
   * Health pings reset this deadline. Defaults to 120000 (2 minutes).
   * Non-positive values disable detection; oversized finite values are clamped to the
   * largest safe Node.js timer delay.
   *
   * Set this to 0 when connecting to a sidecar that does not emit health-ping work items;
   * otherwise an idle but healthy stream will be treated as silent.
   */
  silentDisconnectTimeoutMs?: number;
  /**
   * Consecutive likely-poisoned failures allowed before recreating the gRPC channel.
   * Defaults to 5. Non-positive values disable channel recreation. Must be a safe integer.
   */
  channelRecreateFailureThreshold?: number;
  /**
   * Abandon deliveries that cannot be completed, and reconnect their work-item stream if
   * abandonment cannot be confirmed. Enable only for backends that release outstanding
   * deliveries on disconnect and reject stale tokens. Enabled by the Azure-managed builder;
   * otherwise defaults to false.
   */
  reconnectOnUnconfirmedAbandonment?: boolean;
  /** Version acceptance policy for orchestrations and activities, and the default child version. */
  versioning?: VersioningOptions;
  /**
   * Optional work item filters to control which work items the worker receives.
   * By default, no filters are sent and the worker processes all work items.
   * Set to a WorkItemFilters object to use explicit filters.
   * Set to "auto" to auto-generate filters from the registered orchestrations,
   * activities, and entities.
   * Explicit filter names must be registered in the corresponding task kind before start().
   * Names are checked across all registered versions; filter versions are not validated.
   */
  workItemFilters?: WorkItemFilters | "auto";
  /** Backend concurrency hints for each work-item kind. */
  concurrency?: ConcurrencyOptions;
}

export class TaskHubGrpcWorker {
  private _responseStream: grpc.ClientReadableStream<pb.WorkItem> | null;
  private _registry: Registry;
  private _hostAddress?: string;
  private _tls?: boolean;
  private _grpcChannelOptions?: grpc.ChannelOptions;
  private _grpcChannelCredentials?: grpc.ChannelCredentials;
  private _metadataGenerator?: MetadataGenerator;
  private _isRunning: boolean;
  private _stopWorker: boolean;
  private _stub: stubs.TaskHubSidecarServiceClient | null;
  private _logger: Logger;
  private _pendingWorkItems: Set<Promise<SettlementResult>>;
  private readonly _reconnectOnUnconfirmedAbandonment: boolean;
  private _historyCancellations: Set<() => void>;
  private _shutdownTimeoutMs: number;
  private _silentDisconnectTimeoutMs: number;
  private _silentDisconnectTimer: ReturnType<typeof setTimeout> | null;
  private _channelRecreateFailureThreshold: number;
  private _backoff: ExponentialBackoff;
  private _versioning?: VersioningOptions;
  private _workItemFilters?: WorkItemFilters | "auto";
  private _concurrency: ResolvedConcurrencyOptions;
  private _abortController: AbortController | null;
  private _workerLoopPromise: Promise<void> | null;
  private _deferredStubCloseTimers: Map<stubs.TaskHubSidecarServiceClient, ReturnType<typeof setTimeout>>;
  private readonly _maximumTimerIntervalMs: number | null;
  private readonly _payloads?: PayloadProcessor;

  /**
   * Creates a new TaskHubGrpcWorker instance.
   *
   * @param options Configuration options for the worker.
   */
  constructor(options: TaskHubGrpcWorkerOptions);

  /**
   * Creates a new TaskHubGrpcWorker instance.
   *
   * @param hostAddress The host address to connect to. Defaults to "localhost:4001".
   * @param options gRPC channel options.
   * @param useTLS Whether to use TLS. Defaults to false.
   * @param credentials Optional pre-configured channel credentials. If provided, useTLS is ignored.
   * @param metadataGenerator Optional function to generate per-call metadata (for taskhub, auth tokens, etc.).
   * @param logger Optional logger instance. Defaults to ConsoleLogger.
   * @param shutdownTimeoutMs Optional timeout in milliseconds for graceful shutdown. Defaults to 30000.
   * @deprecated Use the options object constructor instead.
   */
  constructor(
    hostAddress?: string,
    options?: grpc.ChannelOptions,
    useTLS?: boolean,
    credentials?: grpc.ChannelCredentials,
    metadataGenerator?: MetadataGenerator,
    logger?: Logger,
    shutdownTimeoutMs?: number,
  );

  constructor(
    hostAddressOrOptions?: string | TaskHubGrpcWorkerOptions,
    options?: grpc.ChannelOptions,
    useTLS?: boolean,
    credentials?: grpc.ChannelCredentials,
    metadataGenerator?: MetadataGenerator,
    logger?: Logger,
    shutdownTimeoutMs?: number,
  ) {
    let resolvedHostAddress: string | undefined;
    let resolvedOptions: grpc.ChannelOptions | undefined;
    let resolvedUseTLS: boolean | undefined;
    let resolvedCredentials: grpc.ChannelCredentials | undefined;
    let resolvedMetadataGenerator: MetadataGenerator | undefined;
    let resolvedLogger: Logger | undefined;
    let resolvedShutdownTimeoutMs: number | undefined;
    let resolvedSilentDisconnectTimeoutMs: number | undefined;
    let resolvedChannelRecreateFailureThreshold: number | undefined;
    let resolvedVersioning: VersioningOptions | undefined;
    let resolvedWorkItemFilters: WorkItemFilters | "auto" | undefined;
    let resolvedConcurrency: ConcurrencyOptions | undefined;
    let resolvedMaximumTimerIntervalMs: number | null | undefined;

    if (typeof hostAddressOrOptions === "object" && hostAddressOrOptions !== null) {
      // Options object constructor
      resolvedHostAddress = hostAddressOrOptions.hostAddress;
      resolvedOptions = hostAddressOrOptions.options;
      resolvedUseTLS = hostAddressOrOptions.useTLS;
      resolvedCredentials = hostAddressOrOptions.credentials;
      resolvedMetadataGenerator = hostAddressOrOptions.metadataGenerator;
      resolvedLogger = hostAddressOrOptions.logger;
      resolvedShutdownTimeoutMs = hostAddressOrOptions.shutdownTimeoutMs;
      resolvedSilentDisconnectTimeoutMs = hostAddressOrOptions.silentDisconnectTimeoutMs;
      resolvedChannelRecreateFailureThreshold = hostAddressOrOptions.channelRecreateFailureThreshold;
      resolvedVersioning = hostAddressOrOptions.versioning;
      resolvedWorkItemFilters = hostAddressOrOptions.workItemFilters;
      resolvedConcurrency = hostAddressOrOptions.concurrency;
      resolvedMaximumTimerIntervalMs = hostAddressOrOptions.maximumTimerIntervalMs;
      if (hostAddressOrOptions.payloads) this._payloads = new PayloadProcessor(hostAddressOrOptions.payloads);
    } else {
      // Deprecated positional parameters constructor
      resolvedHostAddress = hostAddressOrOptions;
      resolvedOptions = options;
      resolvedUseTLS = useTLS;
      resolvedCredentials = credentials;
      resolvedMetadataGenerator = metadataGenerator;
      resolvedLogger = logger;
      resolvedShutdownTimeoutMs = shutdownTimeoutMs;
    }

    this._maximumTimerIntervalMs = resolveMaximumTimerInterval(resolvedMaximumTimerIntervalMs);
    this._registry = new Registry();
    this._hostAddress = resolvedHostAddress;
    this._tls = resolvedUseTLS;
    // One cookie jar for the worker's lifetime, so unary completions return the backend's affinity cookie
    // even though they use a different HTTP/2 stream (and, after a failure, a different channel).
    this._grpcChannelOptions = withCookieJar(
      resolvedOptions,
      resolvedHostAddress ?? "localhost:4001",
      resolvedCredentials?._isSecure() ?? !!resolvedUseTLS,
    );
    this._grpcChannelCredentials = resolvedCredentials;
    this._metadataGenerator = resolvedMetadataGenerator;
    this._responseStream = null;
    this._isRunning = false;
    this._stopWorker = false;
    this._stub = null;
    this._logger = resolvedLogger ?? new ConsoleLogger();
    this._pendingWorkItems = new Set();
    this._reconnectOnUnconfirmedAbandonment =
      typeof hostAddressOrOptions === "object" && hostAddressOrOptions?.reconnectOnUnconfirmedAbandonment === true;
    this._historyCancellations = new Set();
    this._shutdownTimeoutMs = resolvedShutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    const silentDisconnectTimeoutMs = resolvedSilentDisconnectTimeoutMs ?? DEFAULT_SILENT_DISCONNECT_TIMEOUT_MS;
    if (!Number.isFinite(silentDisconnectTimeoutMs)) {
      throw new RangeError(`silentDisconnectTimeoutMs must be a finite number, got ${silentDisconnectTimeoutMs}`);
    }
    this._silentDisconnectTimeoutMs = Math.min(silentDisconnectTimeoutMs, MAX_TIMER_DELAY_MS);
    this._silentDisconnectTimer = null;
    const channelRecreateFailureThreshold =
      resolvedChannelRecreateFailureThreshold ?? DEFAULT_CHANNEL_RECREATE_FAILURE_THRESHOLD;
    if (!Number.isSafeInteger(channelRecreateFailureThreshold)) {
      throw new RangeError(
        `channelRecreateFailureThreshold must be a safe integer, got ${channelRecreateFailureThreshold}`,
      );
    }
    this._channelRecreateFailureThreshold = channelRecreateFailureThreshold;
    this._backoff = new ExponentialBackoff({
      initialDelayMs: 1000,
      maxDelayMs: 30000,
      multiplier: 2,
      jitterStrategy: "full",
    });
    this._versioning = resolvedVersioning;
    this._workItemFilters = resolvedWorkItemFilters;
    this._concurrency = resolveConcurrencyOptions(resolvedConcurrency);
    this._abortController = null;
    this._workerLoopPromise = null;
    this._deferredStubCloseTimers = new Map();
    if (typeof hostAddressOrOptions === "object" && hostAddressOrOptions?.payloads) {
      registerPayloadPurge(
        this._registry,
        hostAddressOrOptions.payloads.store,
        () => {
          if (!this._stub) throw new Error("The payload purge transport is not connected.");
          return this._stub;
        },
        this._metadataGenerator,
        () => this._abortController?.signal,
        this._logger,
      );
    }
  }

  /** The configured maximum backend timer interval in milliseconds. */
  get maximumTimerIntervalMs(): number | null {
    return this._maximumTimerIntervalMs;
  }

  /**
   * Helper to get metadata for gRPC calls.
   */
  private async _getMetadata(): Promise<grpc.Metadata> {
    if (this._metadataGenerator) {
      return await this._metadataGenerator();
    }
    return new grpc.Metadata();
  }

  /**
   * Registers an orchestrator function with the worker.
   * An optional version permits same-name implementations. Omission or "" is unversioned.
   *
   * @param fn
   * @returns
   */
  addOrchestrator(fn: TOrchestrator, version?: string): string {
    if (this._isRunning) {
      throw new Error("Cannot add orchestrator while worker is running.");
    }

    return this._registry.addOrchestrator(fn, version);
  }

  /**
   * Registers an named orchestrator function with the worker.
   * An optional version permits same-name implementations. Omission or "" is unversioned.
   *
   * @param fn
   * @returns
   */
  addNamedOrchestrator(name: string, fn: TOrchestrator, version?: string): string {
    if (this._isRunning) {
      throw new Error("Cannot add orchestrator while worker is running.");
    }

    this._registry.addNamedOrchestrator(name, fn, version);
    return name;
  }

  /**
   * Registers an activity function with the worker.
   * An optional version permits same-name implementations. Omission or "" is unversioned.
   *
   * @param fn
   * @returns
   */
  addActivity(fn: TActivity<TInput, TOutput>, version?: string): string {
    if (this._isRunning) {
      throw new Error("Cannot add activity while worker is running.");
    }

    return this._registry.addActivity(fn, version);
  }

  /**
   * Registers an named activity function with the worker.
   * An optional version permits same-name implementations. Omission or "" is unversioned.
   *
   * @param fn
   * @returns
   */
  addNamedActivity(name: string, fn: TActivity<TInput, TOutput>, version?: string): string {
    if (this._isRunning) {
      throw new Error("Cannot add activity while worker is running.");
    }

    this._registry.addNamedActivity(name, fn, version);
    return name;
  }

  /**
   * Registers an entity with the worker.
   *
   * @param factory - Factory function that creates entity instances.
   * @returns The registered entity name (normalized to lowercase).
   *
   * @remarks
   * Entity names are derived from the factory function name and normalized to lowercase.
   */
  addEntity(factory: EntityFactory): string {
    if (this._isRunning) {
      throw new Error("Cannot add entity while worker is running.");
    }

    return this._registry.addEntity(factory);
  }

  /**
   * Registers a named entity with the worker.
   *
   * @param name - The name to register the entity under.
   * @param factory - Factory function that creates entity instances.
   * @returns The registered entity name (normalized to lowercase).
   *
   * @remarks
   * Entity names are normalized to lowercase for case-insensitive matching.
   */
  addNamedEntity(name: string, factory: EntityFactory): string {
    if (this._isRunning) {
      throw new Error("Cannot add entity while worker is running.");
    }

    this._registry.addNamedEntity(name, factory);
    return name.toLowerCase();
  }

  /**
   * Processes a single serialized TaskHubSidecarService OrchestratorRequest and
   * returns the serialized OrchestratorResponse.
   *
   * @param request - The protobuf-encoded OrchestratorRequest bytes.
   * @returns The protobuf-encoded OrchestratorResponse bytes.
   *
   * @remarks
   * This is intended for host integrations, such as Azure Functions, that drive a
   * single orchestration work item per invocation instead of running the
   * long-lived gRPC worker loop. It reuses the same execution path as the worker
   * loop, capturing the response in-process rather than completing it over gRPC.
   * Host integrations own any transport-specific encoding (for example base64).
   */
  async processOrchestratorRequest(request: Uint8Array): Promise<Uint8Array> {
    const req = pb.OrchestratorRequest.deserializeBinary(request);
    const stub = new CapturingSidecarStub();
    await this._executeOrchestratorInternal(req, "", stub as unknown as stubs.TaskHubSidecarServiceClient);

    if (!stub.orchestratorResponse) {
      if (stub.abandoned) {
        // Versioning resolved this work item to the abandon (Reject) path. Abandon has no meaning on
        // the single-work-item host path (there is no work-item queue to hand the item back to), so
        // surface a distinct, actionable error instead of the generic "no response" one. Only the
        // Reject failure strategy is unsupported here: VersionFailureStrategy.Fail (or no versioning)
        // resolves in-process and returns a response.
        throw new Error(
          "Orchestrator work item was abandoned because a version mismatch resolved to the Reject " +
            "(abandon) strategy, which the single-work-item processOrchestratorRequest path cannot " +
            "honor (there is no work-item queue to hand the item back to). Set the versioning " +
            "failureStrategy to VersionFailureStrategy.Fail (which fails the orchestration in-process " +
            "and returns a response) or disable versioning for this host integration.",
        );
      }
      throw new Error("Orchestrator execution did not produce a response.");
    }

    return stub.orchestratorResponse.serializeBinary();
  }

  /**
   * Processes a single serialized TaskHubSidecarService EntityBatchRequest and
   * returns the serialized EntityBatchResult.
   *
   * @param request - The protobuf-encoded EntityBatchRequest bytes.
   * @returns The protobuf-encoded EntityBatchResult bytes.
   *
   * @remarks
   * This is intended for host integrations, such as Azure Functions, that drive a
   * single entity batch work item per invocation instead of running the
   * long-lived gRPC worker loop. It reuses the same execution path as the worker
   * loop, capturing the result in-process rather than completing it over gRPC.
   * Host integrations own any transport-specific encoding (for example base64).
   */
  async processEntityBatchRequest(request: Uint8Array): Promise<Uint8Array> {
    const req = pb.EntityBatchRequest.deserializeBinary(request);
    const stub = new CapturingSidecarStub();
    await this._executeEntityInternal(req, "", stub as unknown as stubs.TaskHubSidecarServiceClient);

    if (!stub.entityResult) {
      throw new Error("Entity batch execution did not produce a result.");
    }

    return stub.entityResult.serializeBinary();
  }

  /**
   * In node.js we don't require a new thread as we have a main event loop
   * Therefore, we open the stream and simply listen through the eventemitter behind the scenes
   */
  async start(): Promise<void> {
    if (this._isRunning) {
      throw new Error("The worker is already running.");
    }

    this._validateWorkItemFilters();

    this._stopWorker = false;
    this._backoff.reset();
    const abortController = new AbortController();
    this._abortController = abortController;
    const client = new GrpcClient(this._hostAddress, this._grpcChannelOptions, this._tls, this._grpcChannelCredentials);
    this._stub = client.stub;

    const workerLoopPromise = this.internalRunWorker(client, abortController.signal);
    this._workerLoopPromise = workerLoopPromise;
    workerLoopPromise
      .catch((err) => {
        // Only log if the worker wasn't stopped intentionally
        if (!abortController.signal.aborted) {
          WorkerLogs.workerError(this._logger, err);
        }
      })
      .finally(() => {
        if (this._workerLoopPromise === workerLoopPromise) {
          this._workerLoopPromise = null;
        }
      });

    this._isRunning = true;
  }

  async internalRunWorker(initialClient: GrpcClient, signal?: AbortSignal): Promise<void> {
    let client = initialClient;
    let consecutiveChannelFailures = 0;
    let settlementBackoff: ExponentialBackoff | undefined;

    while (!signal?.aborted && !this._stopWorker) {
      let channelLikelyPoisoned = false;
      let streamEstablished = false;
      let retryStream = false;
      let backoff = this._backoff;

      try {
        await callWithMetadata(
          (request, metadata, callback) =>
            client.stub.hello(request, metadata, { deadline: new Date(Date.now() + HELLO_TIMEOUT_MS) }, callback),
          new Empty(),
          this._metadataGenerator,
          signal,
        );

        const metadata = await this._getMetadata();
        if (signal?.aborted || this._stopWorker) {
          return;
        }

        const stream = client.stub.getWorkItems(this._buildGetWorkItemsRequest(), metadata);
        streamEstablished = true;
        this._responseStream = stream;
        WorkerLogs.workerConnected(this._logger, this._hostAddress ?? "localhost:4001");

        const result = await this._consumeWorkItemStream(
          stream,
          client.stub,
          signal,
          () => {
            consecutiveChannelFailures = 0;
            this._backoff.reset();
          },
          () => {
            settlementBackoff = undefined;
          },
          () => {
            // Reserve this drain's window now. A sibling settling later resets only future drains.
            backoff = settlementBackoff ??= new ExponentialBackoff({ jitterStrategy: "full" });
          },
        );
        if (result.outcome === "shutdown") {
          return;
        }

        if (result.outcome === "silentDisconnect") {
          WorkerLogs.streamTimeout(this._logger, this._silentDisconnectTimeoutMs);
        } else if (result.outcome === "gracefulDrain") {
          WorkerLogs.streamEnded(this._logger);
        }
        retryStream = true;
        channelLikelyPoisoned =
          result.outcome === "silentDisconnect" || (result.outcome === "gracefulDrain" && !result.firstMessageObserved);
      } catch (err) {
        if (signal?.aborted || this._stopWorker) {
          return;
        }

        backoff = this._backoff;
        const error = err instanceof Error ? err : new Error(String(err));
        const status = this._getGrpcStatus(error);
        if (streamEstablished) {
          WorkerLogs.streamErrorInfo(this._logger, error);
          retryStream = true;
        } else {
          WorkerLogs.streamError(this._logger, error);
        }

        if (status === grpc.status.UNAVAILABLE || status === grpc.status.DEADLINE_EXCEEDED) {
          channelLikelyPoisoned = true;
        }
        if (status === grpc.status.UNAUTHENTICATED) {
          consecutiveChannelFailures = 0;
          this._backoff.reset();
        }
      }

      if (channelLikelyPoisoned) {
        consecutiveChannelFailures++;
        if (
          this._channelRecreateFailureThreshold > 0 &&
          consecutiveChannelFailures >= this._channelRecreateFailureThreshold
        ) {
          WorkerLogs.channelRecreating(this._logger, consecutiveChannelFailures);
          const previousStub = client.stub;
          try {
            const recreatedChannelOptions = {
              ...this._grpcChannelOptions,
              "grpc.use_local_subchannel_pool": 1,
            };
            client = new GrpcClient(
              this._hostAddress,
              recreatedChannelOptions,
              this._tls,
              this._grpcChannelCredentials,
            );
          } catch (err) {
            WorkerLogs.workerError(this._logger, err);
            consecutiveChannelFailures = 0;
            this._backoff.reset();
            continue;
          }
          this._stub = client.stub;
          WorkerLogs.channelRecreated(this._logger, this._hostAddress ?? "localhost:4001");
          consecutiveChannelFailures = 0;
          this._backoff.reset();
          this._deferStubClose(previousStub);
          continue;
        }
      }

      try {
        await backoff.wait(signal, (delayMs) => {
          if (retryStream) {
            WorkerLogs.streamRetry(this._logger, delayMs);
          } else {
            WorkerLogs.connectionRetry(this._logger, delayMs);
          }
        });
      } catch (err) {
        if (signal?.aborted || this._stopWorker) {
          return;
        }
        throw err;
      }
    }
  }

  private _deferStubClose(stub: stubs.TaskHubSidecarServiceClient): void {
    const timer = setTimeout(() => {
      this._deferredStubCloseTimers.delete(stub);
      stub.close();
    }, DEFERRED_STUB_CLOSE_DELAY_MS);
    timer.unref();
    this._deferredStubCloseTimers.set(stub, timer);
  }

  private _closeDeferredStubs(): void {
    for (const [stub, timer] of this._deferredStubCloseTimers) {
      clearTimeout(timer);
      stub.close();
    }
    this._deferredStubCloseTimers.clear();
  }

  private _consumeWorkItemStream(
    stream: grpc.ClientReadableStream<pb.WorkItem>,
    stub: stubs.TaskHubSidecarServiceClient,
    signal: AbortSignal | undefined,
    onFirstMessage: () => void,
    onSettled: () => void,
    onDrainStarted: () => void,
  ): Promise<WorkItemStreamResult> {
    return new Promise<WorkItemStreamResult>((resolve, reject) => {
      let silentDisconnectTimer: ReturnType<typeof setTimeout> | undefined;
      let streamTerminated = false;
      let firstMessageObserved = false;
      let activeHandlers = 0;
      let drainTimer: ReturnType<typeof setTimeout> | undefined;

      const clearSilentDisconnectTimer = () => {
        if (silentDisconnectTimer !== undefined) {
          clearTimeout(silentDisconnectTimer);
          if (this._silentDisconnectTimer === silentDisconnectTimer) {
            this._silentDisconnectTimer = null;
          }
          silentDisconnectTimer = undefined;
        }
      };

      const finish = (result: WorkItemStreamResult | undefined, error: Error | undefined, cancelStream: boolean) => {
        if (streamTerminated) {
          return;
        }
        streamTerminated = true;
        clearSilentDisconnectTimer();
        clearTimeout(drainTimer);
        signal?.removeEventListener("abort", onAbort);
        if (this._responseStream === stream) {
          this._responseStream = null;
        }
        stream.removeAllListeners();
        stream.on("error", () => {});
        if (cancelStream) {
          stream.cancel();
        }
        if (result?.outcome !== "shutdown") {
          stream.destroy();
        }

        if (error) {
          reject(error);
        } else if (result) {
          resolve(result);
        }
      };

      const armSilentDisconnectTimer = () => {
        if (this._silentDisconnectTimeoutMs <= 0) {
          return;
        }
        clearSilentDisconnectTimer();
        const timer = setTimeout(() => {
          if (silentDisconnectTimer !== timer) {
            return;
          }
          finish({ outcome: "silentDisconnect", firstMessageObserved }, undefined, true);
        }, this._silentDisconnectTimeoutMs);
        silentDisconnectTimer = timer;
        this._silentDisconnectTimer = timer;
        timer.unref();
      };

      const onAbort = () => {
        finish({ outcome: "shutdown", firstMessageObserved }, undefined, false);
      };

      const reconnect = () => finish({ outcome: "abandonmentUnconfirmed", firstMessageObserved }, undefined, true);
      const onHandlerFinished = (result: SettlementResult) => {
        if (streamTerminated) return;
        activeHandlers--;
        if (result === "settled") onSettled();
        if (result === "abandonmentUnconfirmed" && drainTimer === undefined) {
          onDrainStarted();
          WorkerLogs.drainingAfterAbandonmentFailure(this._logger);
          if (activeHandlers === 0) {
            reconnect();
            return;
          }
          // Node delivers data synchronously: after pause(), every dispatched item is already counted.
          stream.pause();
          clearSilentDisconnectTimer();
          drainTimer = setTimeout(reconnect, SETTLEMENT_DRAIN_TIMEOUT_MS);
          drainTimer.unref();
        }
        if (drainTimer !== undefined && activeHandlers === 0) reconnect();
      };
      stream.on("data", (workItem: pb.WorkItem) => {
        if (streamTerminated || drainTimer !== undefined || signal?.aborted || this._stopWorker) {
          return;
        }
        armSilentDisconnectTimer();
        if (!firstMessageObserved) {
          firstMessageObserved = true;
          onFirstMessage();
        }
        const handler = this._dispatchWorkItem(workItem, stub);
        if (handler && this._reconnectOnUnconfirmedAbandonment) {
          activeHandlers++;
          void handler.then(onHandlerFinished);
        }
      });
      stream.on("end", () => {
        finish(
          { outcome: drainTimer ? "abandonmentUnconfirmed" : "gracefulDrain", firstMessageObserved },
          undefined,
          false,
        );
      });
      stream.on("error", (err: Error) => {
        if (signal?.aborted || this._stopWorker) {
          finish({ outcome: "shutdown", firstMessageObserved }, undefined, false);
          return;
        }
        finish(undefined, err, false);
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      armSilentDisconnectTimer();
    });
  }

  private _dispatchWorkItem(
    workItem: pb.WorkItem,
    stub: stubs.TaskHubSidecarServiceClient,
  ): Promise<SettlementResult> | undefined {
    const completionToken = workItem.getCompletiontoken();
    if (workItem.hasOrchestratorrequest()) {
      WorkerLogs.workItemReceived(
        this._logger,
        "Orchestrator Request",
        workItem.getOrchestratorrequest()?.getInstanceid(),
      );
      return this._executeOrchestrator(
        workItem.getOrchestratorrequest() as pb.OrchestratorRequest,
        completionToken,
        stub,
      );
    } else if (workItem.hasActivityrequest()) {
      WorkerLogs.workItemReceived(this._logger, "Activity Request");
      return this._executeActivity(workItem.getActivityrequest() as pb.ActivityRequest, completionToken, stub);
    } else if (workItem.hasEntityrequest()) {
      const entityRequest = workItem.getEntityrequest() as pb.EntityBatchRequest;
      WorkerLogs.entityRequestReceived(this._logger, entityRequest.getInstanceid(), "Entity Request");
      return this._executeEntity(entityRequest, completionToken, stub);
    } else if (workItem.hasEntityrequestv2()) {
      const entityRequestV2 = workItem.getEntityrequestv2() as pb.EntityRequest;
      WorkerLogs.entityRequestReceived(this._logger, entityRequestV2.getInstanceid(), "Entity Request V2");
      return this._executeEntityV2(entityRequestV2, completionToken, stub);
    } else if (!workItem.hasHealthping()) {
      WorkerLogs.unknownWorkItem(this._logger);
    }
  }

  private _getGrpcStatus(error: Error): grpc.status | undefined {
    const code = (error as Partial<grpc.ServiceError>).code;
    return typeof code === "number" ? code : undefined;
  }

  /**
   * Stop the worker and wait for any pending work items to complete.
   * Uses a configurable timeout (default 30s) to wait for in-flight work.
   */
  async stop(): Promise<void> {
    if (!this._isRunning) {
      throw new Error("The worker is not running.");
    }

    const responseStream = this._responseStream;
    this._stopWorker = true;
    this._abortController?.abort();
    for (const cancel of this._historyCancellations) {
      cancel();
    }
    this._clearSilentDisconnectTimer();

    const streamClosed = responseStream
      ? new Promise<void>((resolve) => {
          responseStream.once("end", resolve);
          responseStream.once("close", resolve);
          responseStream.once("error", () => resolve());
        })
      : undefined;
    responseStream?.cancel();

    // Wait for the stream to react to cancellation using events rather than a fixed delay.
    // This avoids race conditions caused by relying on timing alone.
    if (streamClosed) {
      try {
        await withTimeout(streamClosed, 1000, "Timed out waiting for response stream to close after cancellation");
      } catch {
        // If we time out waiting for the stream to close, proceed with forced cleanup below.
      }
    }

    // Now safe to remove listeners and destroy
    responseStream?.removeAllListeners();
    responseStream?.destroy();
    if (this._responseStream === responseStream) {
      this._responseStream = null;
    }

    // Wait for pending work items to complete with timeout
    if (this._pendingWorkItems.size > 0) {
      WorkerLogs.shutdownWaiting(this._logger, this._pendingWorkItems.size);
      try {
        await withTimeout(
          Promise.all(this._pendingWorkItems),
          this._shutdownTimeoutMs,
          `Shutdown timed out after ${this._shutdownTimeoutMs}ms waiting for pending work items`,
        );
        WorkerLogs.shutdownCompleted(this._logger);
      } catch (e) {
        const error = e instanceof Error ? e : new Error(String(e));
        WorkerLogs.shutdownTimeout(this._logger, error.message);
      }
    }

    this._closeDeferredStubs();
    if (this._stub) {
      // Close the gRPC client - this is a synchronous operation
      this._stub.close();
    }
    this._isRunning = false;
    this._abortController = null;

    // Brief pause to allow gRPC cleanup
    // https://github.com/grpc/grpc-node/issues/1563#issuecomment-829483711
    await sleep(1000);
  }

  private _clearSilentDisconnectTimer(): void {
    if (this._silentDisconnectTimer !== null) {
      clearTimeout(this._silentDisconnectTimer);
      this._silentDisconnectTimer = null;
    }
  }

  private _validateWorkItemFilters(): void {
    const filters = this._workItemFilters;
    if (filters === undefined || filters === "auto") {
      return;
    }

    const errors: string[] = [];
    function checkNames(
      category: string,
      entries: { name: string }[] | undefined,
      registeredNames: string[],
      ignoreCase = false,
    ): void {
      const registered = new Set(registeredNames);
      const unknown = (entries ?? [])
        .map(({ name }) => name)
        .filter((name) => !name || !registered.has(ignoreCase ? name.toLowerCase() : name))
        .map((name) => name || "<empty>");
      if (unknown.length > 0) {
        errors.push(`${category}: [${unknown.join(", ")}]`);
      }
    }

    checkNames("Orchestrations", filters.orchestrations, this._registry.getOrchestratorNames());
    checkNames("Activities", filters.activities, this._registry.getActivityNames());
    checkNames("Entities", filters.entities, this._registry.getEntityNames(), true);
    if (errors.length > 0) {
      throw new Error(
        "Cannot start worker: work item filter names do not match registered tasks. " +
          "Register them on this worker or remove them from the filters. " +
          errors.join(" "),
      );
    }
  }

  /**
   * Builds the GetWorkItemsRequest, attaching work item filters based on configuration.
   * - undefined (default): no filters sent, worker receives all work items
   * - "auto": auto-generate filters from the registry
   * - explicit WorkItemFilters: use as provided
   */
  private _buildGetWorkItemsRequest(): pb.GetWorkItemsRequest {
    const request = new pb.GetWorkItemsRequest();
    request.setCapabilitiesList([pb.WorkerCapability.WORKER_CAPABILITY_HISTORY_STREAMING]);
    if (this._payloads) request.addCapabilities(pb.WorkerCapability.WORKER_CAPABILITY_LARGE_PAYLOADS);
    request.setMaxconcurrentactivityworkitems(
      Math.min(this._concurrency.maximumConcurrentActivityWorkItems, MAX_PROTOCOL_CONCURRENCY),
    );
    request.setMaxconcurrentorchestrationworkitems(
      Math.min(this._concurrency.maximumConcurrentOrchestrationWorkItems, MAX_PROTOCOL_CONCURRENCY),
    );
    request.setMaxconcurrententityworkitems(
      Math.min(this._concurrency.maximumConcurrentEntityWorkItems, MAX_PROTOCOL_CONCURRENCY),
    );

    if (this._workItemFilters !== undefined) {
      const filters =
        this._workItemFilters === "auto"
          ? generateWorkItemFiltersFromRegistry(this._registry, this._versioning)
          : this._workItemFilters;
      request.setWorkitemfilters(toGrpcWorkItemFilters(this._payloads ? withPayloadPurgeFilters(filters) : filters));
    }

    return request;
  }

  /**
   * Result of version compatibility check.
   */
  private _checkVersionCompatibility(
    orchestrationVersion: string | undefined,
    taskName: string | undefined,
    taskKind: "orchestrator" | "activity",
  ): {
    compatible: boolean;
    shouldFail: boolean;
    orchestrationVersion?: string;
    errorType?: string;
    errorMessage?: string;
  } {
    if (this._payloads && isPayloadPurgeTask(taskName, taskKind)) return { compatible: true, shouldFail: false };
    // If no versioning options configured or match strategy is None, always compatible
    if (
      !this._versioning ||
      (this._versioning.matchStrategy ?? VersionMatchStrategy.None) === VersionMatchStrategy.None
    ) {
      return { compatible: true, shouldFail: false };
    }

    const workerVersion = this._versioning.version ?? "";

    let compatible = false;
    let errorType = "VersionMismatch";
    let errorMessage = "";

    switch (this._versioning.matchStrategy) {
      case VersionMatchStrategy.Strict:
        // Only process if versions match (using semantic comparison)
        compatible = compareVersions(orchestrationVersion, workerVersion) === 0;
        if (!compatible) {
          errorMessage = `The orchestration version '${orchestrationVersion ?? ""}' does not match the worker version '${workerVersion}'.`;
        }
        break;

      case VersionMatchStrategy.CurrentOrOlder:
        // Process if orchestration version is current or older
        if (!orchestrationVersion) {
          // Empty orchestration version is considered older
          compatible = true;
        } else {
          compatible = compareVersions(orchestrationVersion, workerVersion) <= 0;
          if (!compatible) {
            errorMessage = `The orchestration version '${orchestrationVersion}' is greater than the worker version '${workerVersion}'.`;
          }
        }
        break;

      default:
        // Unknown match strategy - treat as version error
        compatible = false;
        errorType = "VersionError";
        errorMessage = `The version match strategy '${this._versioning.matchStrategy}' is unknown.`;
        break;
    }

    if (!compatible) {
      const shouldFail = this._versioning.failureStrategy === VersionFailureStrategy.Fail;
      return { compatible: false, shouldFail, orchestrationVersion, errorType, errorMessage };
    }

    return { compatible: true, shouldFail: false };
  }

  /**
   * Extracts the orchestration version from the ExecutionStarted event in the request.
   */
  private _getOrchestrationVersion(req: pb.OrchestratorRequest): string | undefined {
    // Look for ExecutionStarted event in both past and new events
    const allEvents = [...req.getPasteventsList(), ...req.getNeweventsList()];

    for (const event of allEvents) {
      if (event.hasExecutionstarted()) {
        return event.getExecutionstarted()?.getVersion()?.getValue();
      }
    }

    return undefined;
  }

  private _trackPendingWorkItem(
    workPromise: Promise<SettlementResult>,
    onError: (error: Error) => void,
    abandon: () => Promise<unknown>,
    signal?: AbortSignal,
  ): Promise<SettlementResult> {
    const handle = async (): Promise<SettlementResult> => {
      try {
        const result = await workPromise;
        if (result !== "completionFailed" || !this._reconnectOnUnconfirmedAbandonment) return result;
      } catch (error) {
        onError(error instanceof Error ? error : new Error(String(error)));
        // A failed history read occurs before replay, so it can be abandoned even without stream recovery.
        if (!(error instanceof HistoryReadError) && !this._payloads && !this._reconnectOnUnconfirmedAbandonment) {
          return "notSent";
        }
      }
      if (signal?.aborted) return "notSent";
      return this._settle(abandon, (error) => WorkerLogs.workerError(this._logger, error), "abandonmentUnconfirmed");
    };
    const handledPromise = handle().finally(() => {
      this._pendingWorkItems.delete(handledPromise);
    });

    this._pendingWorkItems.add(handledPromise);
    return handledPromise;
  }

  private async _settle(
    send: () => Promise<unknown>,
    onError: (error: unknown) => void,
    failure: "completionFailed" | "abandonmentUnconfirmed" = "completionFailed",
  ): Promise<SettlementResult> {
    try {
      await send();
      return "settled";
    } catch (error) {
      // NOT_FOUND can also mean the hub is missing or inaccessible, not that the token is stale.
      onError(error);
      return failure;
    }
  }

  private async _deliverResponse<TReq, TRes>(
    method: Parameters<typeof callWithMetadata<TReq, TRes>>[0],
    request: TReq,
    signal?: AbortSignal,
  ): Promise<TRes> {
    let backoff: ExponentialBackoff | undefined;
    for (;;) {
      try {
        return await callWithMetadata(method, request, this._metadataGenerator, signal);
      } catch (error) {
        const status = error instanceof Error ? this._getGrpcStatus(error) : undefined;
        if (
          status !== grpc.status.UNAVAILABLE &&
          status !== grpc.status.UNKNOWN &&
          status !== grpc.status.DEADLINE_EXCEEDED &&
          status !== grpc.status.INTERNAL
        ) {
          throw error;
        }
        backoff ??= new ExponentialBackoff({
          initialDelayMs: 200,
          maxDelayMs: 15000,
          maxAttempts: 9, // Ten SDK sends; configured gRPC transport retries still apply to each send.
          jitterStrategy: "positive",
          jitterFactor: 0.2,
        });
        if (!backoff.canRetry()) throw error;
        await backoff.wait(signal);
      }
    }
  }

  /**
   * Executes an orchestrator request and tracks it as a pending work item.
   */
  private _executeOrchestrator(
    req: pb.OrchestratorRequest,
    completionToken: string,
    stub: stubs.TaskHubSidecarServiceClient,
  ): Promise<SettlementResult> {
    const retrySignal = this._abortController?.signal;
    const workPromise = this._executeOrchestratorInternal(req, completionToken, stub, retrySignal);
    return this._trackPendingWorkItem(
      workPromise,
      (error) => WorkerLogs.executionError(this._logger, req.getInstanceid() || "(unknown)", error),
      () =>
        this._deliverResponse(
          stub.abandonTaskOrchestratorWorkItem.bind(stub),
          new pb.AbandonOrchestrationTaskRequest().setCompletiontoken(completionToken),
          retrySignal,
        ),
      retrySignal,
    );
  }

  private async _streamOrchestrationHistory(
    req: pb.OrchestratorRequest,
    stub: stubs.TaskHubSidecarServiceClient,
    signal?: AbortSignal,
  ): Promise<pb.HistoryEvent[]> {
    const request = new pb.StreamInstanceHistoryRequest();
    request.setInstanceid(req.getInstanceid());
    request.setExecutionid(req.getExecutionid());
    request.setForworkitemprocessing(true);
    return new Promise<pb.HistoryEvent[]>((resolve, reject) => {
      const events: pb.HistoryEvent[] = [];
      let stream: grpc.ClientReadableStream<pb.HistoryChunk> | undefined;
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        stream?.removeListener("data", onData);
        stream?.removeListener("end", onEnd);
        stream?.removeListener("error", onError);
        stream?.removeListener("close", onClose);
        this._historyCancellations.delete(cancel);
        stream?.destroy();
        if (error) reject(error);
        else resolve(events);
      };
      const onData = (chunk: pb.HistoryChunk) => {
        for (const event of chunk.getEventsList()) {
          events.push(event);
        }
      };
      const onEnd = () => finish();
      const onError = (error: unknown) => finish(error instanceof Error ? error : new Error(String(error)));
      const onClose = () => finish(new Error("Orchestration history stream closed before all history was received."));
      const cancel = () => {
        if (stream) stream.cancel();
        else finish(new Error("Orchestration history hydration was cancelled."));
      };
      // Track metadata acquisition too: a stalled token refresh must not outlive shutdown.
      this._historyCancellations.add(cancel);
      this._getMetadata()
        .then((metadata) => {
          if (settled) return;
          signal?.throwIfAborted();
          stream = stub.streamInstanceHistory(request, metadata);
          if (this._payloads) {
            readPayloadHistory(stream, this._payloads, signal).then((hydrated) => {
              for (const event of hydrated) events.push(event);
              finish();
            }, onError);
            return;
          }
          stream.on("data", onData);
          stream.once("end", onEnd);
          stream.once("error", onError);
          stream.once("close", onClose);
        })
        .catch(onError);
    });
  }

  /**
   * Internal implementation of orchestrator execution.
   */
  private async _executeOrchestratorInternal(
    req: pb.OrchestratorRequest,
    completionToken: string,
    stub: stubs.TaskHubSidecarServiceClient,
    retrySignal?: AbortSignal,
  ): Promise<SettlementResult> {
    const instanceId = req.getInstanceid();
    const complete = (response: pb.OrchestratorResponse) =>
      this._settle(
        () => this._deliverResponse(stub.completeOrchestratorTask.bind(stub), response, retrySignal),
        (error) => WorkerLogs.completionError(this._logger, instanceId, error),
      );

    if (this._payloads) await this._payloads.resolve(req, retrySignal);

    if (!instanceId) {
      throw new Error(`Could not execute the orchestrator as the instanceId was not provided (${instanceId})`);
    }

    if (req.getRequireshistorystreaming()) {
      let pastEvents: pb.HistoryEvent[];
      try {
        pastEvents = await this._streamOrchestrationHistory(req, stub, retrySignal);
        retrySignal?.throwIfAborted();
      } catch (error) {
        if (retrySignal?.aborted) return "notSent";
        if (error instanceof PayloadHydrationError) throw error.cause;
        throw new HistoryReadError(error);
      }

      if (
        !pastEvents.some((event) => event.hasExecutionstarted()) &&
        !req.getNeweventsList().some((event) => event.hasExecutionstarted())
      ) {
        const error = new Error("The provided orchestration history was incomplete");
        WorkerLogs.executionError(this._logger, instanceId, error);
        const res = new pb.OrchestratorResponse();
        res.setInstanceid(instanceId);
        res.setCompletiontoken(completionToken);
        res.setActionsList([
          pbh.newCompleteOrchestrationAction(
            -1,
            pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED,
            undefined,
            pbh.newFailureDetails(error),
          ),
        ]);
        return complete(res);
      }
      req.setPasteventsList(pastEvents);
    }

    // Check version compatibility if versioning is enabled
    const taskName = [...req.getPasteventsList(), ...req.getNeweventsList()]
      .find((event) => event.hasExecutionstarted())
      ?.getExecutionstarted()
      ?.getName();
    const versionCheckResult = this._checkVersionCompatibility(
      this._getOrchestrationVersion(req),
      taskName,
      "orchestrator",
    );
    if (!versionCheckResult.compatible) {
      if (versionCheckResult.shouldFail) {
        // Fail the orchestration with version mismatch error
        WorkerLogs.versionMismatchFail(
          this._logger,
          instanceId,
          versionCheckResult.errorType!,
          versionCheckResult.errorMessage!,
        );

        const failureDetails = pbh.newVersionMismatchFailureDetails(
          versionCheckResult.errorType!,
          versionCheckResult.errorMessage!,
        );

        const actions = [
          pbh.newCompleteOrchestrationAction(
            -1,
            pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED,
            undefined,
            failureDetails,
          ),
        ];

        const res = new pb.OrchestratorResponse();
        res.setInstanceid(instanceId);
        res.setCompletiontoken(completionToken);
        res.setActionsList(actions);

        return complete(res);
      } else {
        // Reject the work item - explicitly abandon it so it can be picked up by another worker
        WorkerLogs.versionMismatchAbandon(
          this._logger,
          instanceId,
          versionCheckResult.errorType!,
          versionCheckResult.errorMessage!,
        );

        const request = new pb.AbandonOrchestrationTaskRequest().setCompletiontoken(completionToken);
        return this._settle(
          () => this._deliverResponse(stub.abandonTaskOrchestratorWorkItem.bind(stub), request, retrySignal),
          (error) => WorkerLogs.completionError(this._logger, instanceId, error),
          "abandonmentUnconfirmed",
        );
      }
    }

    // Find the ExecutionStartedEvent from either past or new events for tracing
    const allProtoEvents = [...req.getPasteventsList(), ...req.getNeweventsList()];
    let executionStartedProtoEvent: pb.ExecutionStartedEvent | undefined;
    for (const protoEvent of allProtoEvents) {
      if (protoEvent.hasExecutionstarted()) {
        executionStartedProtoEvent = protoEvent.getExecutionstarted()!;
        break;
      }
    }

    // Start the orchestration span BEFORE execution so failures are traced
    const orchTraceContext = req.getOrchestrationtracecontext();
    const tracingResult = executionStartedProtoEvent
      ? startSpanForOrchestrationExecution(executionStartedProtoEvent, orchTraceContext, instanceId)
      : undefined;

    // Emit retroactive spans for tasks/sub-orchestrations that completed/failed and timers
    // that fired. This follows the .NET SDK pattern where these spans are emitted from
    // history events BEFORE the orchestrator executor runs.
    const orchName = executionStartedProtoEvent?.getName() ?? "";
    if (tracingResult) {
      processNewEventsForTracing(
        tracingResult.span,
        req.getPasteventsList(),
        req.getNeweventsList(),
        instanceId,
        orchName,
      );
    }

    let res;

    try {
      const source = req.getPropertiesMap().get("sourceInstanceId");
      let sourceInstanceId: string | undefined;
      if (source !== undefined) {
        switch (source.getKindCase()) {
          case Value.KindCase.STRING_VALUE:
            sourceInstanceId = source.getStringValue();
            break;
          case Value.KindCase.NULL_VALUE:
            break;
          default:
            throw new TypeError("OrchestratorRequest sourceInstanceId must be a string or null.");
        }
      }

      const executor = new OrchestrationExecutor(
        this._registry,
        this._logger,
        this.maximumTimerIntervalMs,
        this._versioning?.defaultVersion,
      );
      const result = await executor.execute(
        req.getInstanceid(),
        req.getPasteventsList(),
        req.getNeweventsList(),
        req.getExecutionid()?.getValue(),
        sourceInstanceId,
      );

      // Process actions to inject trace context into scheduled tasks, sub-orchestrations, etc.
      if (tracingResult) {
        const executionId = req.getExecutionid()?.getValue();
        processActionsForTracing(tracingResult.span, result.actions, orchName, instanceId, executionId);
      }

      res = new pb.OrchestratorResponse();
      res.setInstanceid(req.getInstanceid());
      res.setCompletiontoken(completionToken);
      res.setActionsList(result.actions);
      if (result.customStatus !== undefined) {
        res.setCustomstatus(pbh.getStringValue(result.customStatus));
      }

      // Set the OrchestrationTraceContext on the response for replay continuity
      if (tracingResult) {
        const orchTraceCtxPb = createOrchestrationTraceContextPb(tracingResult.spanInfo);
        res.setOrchestrationtracecontext(orchTraceCtxPb);

        // Set orchestration completion status attribute and span status
        // (OK for success, ERROR for failed orchestrations — matching .NET)
        setOrchestrationStatusFromActions(tracingResult.span, result.actions);
      }
    } catch (e: unknown) {
      const error = e instanceof Error ? e : new Error(String(e));
      WorkerLogs.executionError(this._logger, req.getInstanceid(), error);

      // Record the failure on the tracing span
      if (tracingResult) {
        setSpanError(tracingResult.span, error);
        // Set just the status attribute — don't call setOrchestrationStatusFromActions
        // which would overwrite the specific error message with a generic one
        tracingResult.span.setAttribute(DurableTaskAttributes.TASK_STATUS, "Failed");
      }

      const failureDetails = pbh.newFailureDetails(error);

      const actions = [
        pbh.newCompleteOrchestrationAction(
          -1,
          pb.OrchestrationStatus.ORCHESTRATION_STATUS_FAILED,
          undefined,
          failureDetails,
        ),
      ];

      res = new pb.OrchestratorResponse();
      res.setInstanceid(req.getInstanceid());
      res.setCompletiontoken(completionToken);
      res.setActionsList(actions);
    } finally {
      // Always end the orchestration span, regardless of success or failure.
      // Status (OK/Error) is set in the respective try/catch branches above.
      endSpan(tracingResult?.span);
    }

    // Storage failures must reach the queue boundary, not become failed business completions.
    if (this._payloads) await this._payloads.externalize(res, retrySignal);
    return complete(res);
  }

  /**
   * Executes an activity request and tracks it as a pending work item.
   */
  private _executeActivity(
    req: pb.ActivityRequest,
    completionToken: string,
    stub: stubs.TaskHubSidecarServiceClient,
  ): Promise<SettlementResult> {
    const retrySignal = this._abortController?.signal;
    const workPromise = this._executeActivityInternal(req, completionToken, stub, retrySignal);
    return this._trackPendingWorkItem(
      workPromise,
      (error) => WorkerLogs.workerError(this._logger, error),
      () =>
        this._deliverResponse(
          stub.abandonTaskActivityWorkItem.bind(stub),
          new pb.AbandonActivityTaskRequest().setCompletiontoken(completionToken),
          retrySignal,
        ),
      retrySignal,
    );
  }

  /**
   * Internal implementation of activity execution.
   */
  private async _executeActivityInternal(
    req: pb.ActivityRequest,
    completionToken: string,
    stub: stubs.TaskHubSidecarServiceClient,
    retrySignal?: AbortSignal,
  ): Promise<SettlementResult> {
    if (this._payloads) await this._payloads.resolve(req, retrySignal);
    const instanceId = req.getOrchestrationinstance()?.getInstanceid();

    if (!instanceId) {
      throw new Error("Activity request does not contain an orchestration instance id");
    }

    const versionCheck = this._checkVersionCompatibility(req.getVersion()?.getValue(), req.getName(), "activity");
    if (!versionCheck.compatible && !versionCheck.shouldFail) {
      WorkerLogs.versionMismatchAbandon(this._logger, instanceId, versionCheck.errorType!, versionCheck.errorMessage!);
      const abandon = new pb.AbandonActivityTaskRequest().setCompletiontoken(completionToken);
      return this._settle(
        () => this._deliverResponse(stub.abandonTaskActivityWorkItem.bind(stub), abandon, retrySignal),
        (error) => WorkerLogs.completionError(this._logger, instanceId, error),
        "abandonmentUnconfirmed",
      );
    }

    const res = new pb.ActivityResponse()
      .setInstanceid(instanceId)
      .setTaskid(req.getTaskid())
      .setCompletiontoken(completionToken);

    // Start the activity span for distributed tracing
    const activitySpan = startSpanForTaskExecution(req);

    try {
      if (!versionCheck.compatible) {
        const error = new Error(versionCheck.errorMessage);
        WorkerLogs.activityExecutionError(this._logger, req.getName(), error);
        setSpanError(activitySpan, error);
        res.setFailuredetails(
          pbh.newVersionMismatchFailureDetails(versionCheck.errorType!, versionCheck.errorMessage!),
        );
      } else {
        const executor = new ActivityExecutor(this._registry, this._logger);
        const executeActivity = () =>
          executor.execute(
            instanceId,
            req.getName(),
            req.getTaskid(),
            req.getInput()?.getValue() ?? "",
            req.getVersion()?.getValue(),
          );
        const otel = getOtelApi();
        const result =
          otel && activitySpan
            ? await otel.context.with(otel.trace.setSpan(otel.context.active(), activitySpan), executeActivity)
            : await executeActivity();
        res.setResult(new StringValue().setValue(result ?? ""));
        setSpanOk(activitySpan);
      }
    } catch (e: unknown) {
      const error = e instanceof Error ? e : new Error(String(e));
      WorkerLogs.activityExecutionError(this._logger, req.getName(), error);

      setSpanError(activitySpan, error);

      const failureDetails = pbh.newFailureDetails(error);

      res.setFailuredetails(failureDetails);
    } finally {
      // End the activity span BEFORE the gRPC completion call.
      // This ensures the span duration reflects only the activity execution time,
      // not the network latency of reporting back to the sidecar.
      // Status (OK/Error) is set in the respective try/catch branches above.
      endSpan(activitySpan);
    }

    if (this._payloads) await this._payloads.externalize(res, retrySignal);
    return this._settle(
      () => this._deliverResponse(stub.completeActivityTask.bind(stub), res, retrySignal),
      (error) => WorkerLogs.activityResponseError(this._logger, req.getName(), req.getTaskid(), instanceId, error),
    );
  }

  /**
   * Executes an entity batch request and tracks it as a pending work item.
   */
  private _executeEntity(
    req: pb.EntityBatchRequest,
    completionToken: string,
    stub: stubs.TaskHubSidecarServiceClient,
    operationInfos?: pb.OperationInfo[],
  ): Promise<SettlementResult> {
    const retrySignal = this._abortController?.signal;
    const workPromise = this._executeEntityInternal(req, completionToken, stub, operationInfos, retrySignal);
    return this._trackPendingWorkItem(
      workPromise,
      (error) => WorkerLogs.workerError(this._logger, error),
      () =>
        this._deliverResponse(
          stub.abandonTaskEntityWorkItem.bind(stub),
          new pb.AbandonEntityTaskRequest().setCompletiontoken(completionToken),
          retrySignal,
        ),
      retrySignal,
    );
  }

  /**
   * Internal implementation of entity batch execution.
   *
   * @param req - The entity batch request from the sidecar.
   * @param completionToken - The completion token for the work item.
   * @param stub - The gRPC stub for completing the task.
   * @param operationInfos - Optional V2 operation info list to include in the result.
   *
   * @remarks
   * This method looks up the entity by name, creates a TaskEntityShim, executes the batch,
   * and sends the result back to the sidecar.
   */
  private async _executeEntityInternal(
    req: pb.EntityBatchRequest,
    completionToken: string,
    stub: stubs.TaskHubSidecarServiceClient,
    operationInfos?: pb.OperationInfo[],
    retrySignal?: AbortSignal,
  ): Promise<SettlementResult> {
    let originalState: StringValue | undefined;
    if (this._payloads) {
      // Hydration replaces the wire value (possibly a storage token) in place.
      originalState = req.getEntitystate()?.clone();
      await this._payloads.resolve(req, retrySignal);
    }
    const instanceIdString = req.getInstanceid();

    if (!instanceIdString) {
      throw new Error("Entity request does not contain an instance id");
    }

    // Parse the entity instance ID (format: @name@key)
    let entityId: EntityInstanceId;
    try {
      entityId = EntityInstanceId.fromString(instanceIdString);
    } catch (e: any) {
      WorkerLogs.entityInstanceIdParseError(this._logger, instanceIdString, e);
      // Return error result for all operations
      const batchResult = this._createEntityNotFoundResult(
        req,
        completionToken,
        `Invalid entity instance id format: '${instanceIdString}'`,
      );
      return this._sendEntityResult(batchResult, originalState, stub, operationInfos, retrySignal);
    }

    let batchResult: pb.EntityBatchResult;

    try {
      // Look up the entity factory by name
      const factory = this._registry.getEntity(entityId.name);

      if (factory) {
        // Create the entity instance and execute the batch
        const entity = factory();
        const shim = new TaskEntityShim(entity, entityId);
        batchResult = await shim.executeAsync(req);
        batchResult.setCompletiontoken(completionToken);
      } else {
        // Entity not found - return error result for all operations
        WorkerLogs.entityNotFound(this._logger, entityId.name);
        batchResult = this._createEntityNotFoundResult(
          req,
          completionToken,
          `No entity task named '${entityId.name}' was found.`,
        );
      }
    } catch (e: any) {
      // Framework-level error - return result with failure details
      // This will cause the batch to be abandoned and retried
      WorkerLogs.entityExecutionFailed(this._logger, entityId.name, e);

      const failureDetails = pbh.newFailureDetails(e);

      batchResult = new pb.EntityBatchResult();
      batchResult.setCompletiontoken(completionToken);
      batchResult.setFailuredetails(failureDetails);
    }

    return this._sendEntityResult(batchResult, originalState, stub, operationInfos, retrySignal);
  }

  /**
   * Executes an entity request (V2 format) and tracks it as a pending work item.
   */
  private _executeEntityV2(
    req: pb.EntityRequest,
    completionToken: string,
    stub: stubs.TaskHubSidecarServiceClient,
  ): Promise<SettlementResult> {
    const retrySignal = this._abortController?.signal;
    const workPromise = this._executeEntityV2Internal(req, completionToken, stub, retrySignal);
    return this._trackPendingWorkItem(
      workPromise,
      (error) => WorkerLogs.workerError(this._logger, error),
      () =>
        this._deliverResponse(
          stub.abandonTaskEntityWorkItem.bind(stub),
          new pb.AbandonEntityTaskRequest().setCompletiontoken(completionToken),
          retrySignal,
        ),
      retrySignal,
    );
  }

  /**
   * Internal implementation of V2 entity execution.
   *
   * @param req - The entity request (V2) from the sidecar.
   * @param completionToken - The completion token for the work item.
   * @param stub - The gRPC stub for completing the task.
   *
   * @remarks
   * This method handles the V2 entity request format which uses HistoryEvent
   * instead of OperationRequest. It converts the V2 format to V1 format
   * (EntityBatchRequest) and delegates to the existing execution logic.
   */
  private async _executeEntityV2Internal(
    req: pb.EntityRequest,
    completionToken: string,
    stub: stubs.TaskHubSidecarServiceClient,
    retrySignal?: AbortSignal,
  ): Promise<SettlementResult> {
    // Convert before hydration so the shared V1 path can retain the original state for rollback.
    const batchRequest = new pb.EntityBatchRequest();
    batchRequest.setInstanceid(req.getInstanceid());

    // Copy entity state
    const entityState = req.getEntitystate();
    if (entityState) {
      batchRequest.setEntitystate(entityState);
    }

    // Convert HistoryEvent operations to OperationRequest format
    // Also build the operationInfos list for V2 responses
    const historyEvents = req.getOperationrequestsList();
    const operations: pb.OperationRequest[] = [];
    const operationInfos: pb.OperationInfo[] = [];

    for (const event of historyEvents) {
      const eventType = event.getEventtypeCase();

      if (eventType === pb.HistoryEvent.EventtypeCase.ENTITYOPERATIONSIGNALED) {
        const signaled = event.getEntityoperationsignaled();
        if (signaled) {
          const opRequest = new pb.OperationRequest();
          opRequest.setOperation(signaled.getOperation());
          opRequest.setRequestid(signaled.getRequestid());
          const input = signaled.getInput();
          if (input) {
            opRequest.setInput(input);
          }
          operations.push(opRequest);

          // Build OperationInfo for signaled operations (no response destination)
          const opInfo = new pb.OperationInfo();
          opInfo.setRequestid(signaled.getRequestid());
          // Signals don't send a response, so responseDestination is null
          operationInfos.push(opInfo);
        }
      } else if (eventType === pb.HistoryEvent.EventtypeCase.ENTITYOPERATIONCALLED) {
        const called = event.getEntityoperationcalled();
        if (called) {
          const opRequest = new pb.OperationRequest();
          opRequest.setOperation(called.getOperation());
          opRequest.setRequestid(called.getRequestid());
          const input = called.getInput();
          if (input) {
            opRequest.setInput(input);
          }
          operations.push(opRequest);

          // Build OperationInfo for called operations (with response destination)
          const opInfo = new pb.OperationInfo();
          opInfo.setRequestid(called.getRequestid());

          // Called operations send responses to the parent orchestration
          const parentInstanceId = called.getParentinstanceid();
          const parentExecutionId = called.getParentexecutionid();
          if (parentInstanceId || parentExecutionId) {
            const responseDestination = new pb.OrchestrationInstance();
            if (parentInstanceId) {
              responseDestination.setInstanceid(parentInstanceId.getValue());
            }
            if (parentExecutionId) {
              // executionId needs to be wrapped in a StringValue
              const execIdValue = new StringValue();
              execIdValue.setValue(parentExecutionId.getValue());
              responseDestination.setExecutionid(execIdValue);
            }
            opInfo.setResponsedestination(responseDestination);
          }
          operationInfos.push(opInfo);
        }
      } else {
        WorkerLogs.entityUnknownOperationEventType(this._logger, eventType.toString());
      }
    }

    batchRequest.setOperationsList(operations);

    // Delegate to the V1 execution logic with V2 operationInfos
    return this._executeEntityInternal(batchRequest, completionToken, stub, operationInfos, retrySignal);
  }

  /**
   * Creates an EntityBatchResult for when an entity is not found.
   *
   * @remarks
   * Returns a non-retriable error for each operation in the batch.
   */
  private _createEntityNotFoundResult(
    req: pb.EntityBatchRequest,
    completionToken: string,
    errorMessage: string,
  ): pb.EntityBatchResult {
    const batchResult = new pb.EntityBatchResult();
    batchResult.setCompletiontoken(completionToken);

    // State is unmodified - return the original state
    const originalState = req.getEntitystate();
    if (originalState) {
      batchResult.setEntitystate(originalState);
    }

    // Create a failure result for each operation in the batch
    const operations = req.getOperationsList();
    const results: pb.OperationResult[] = [];

    for (let i = 0; i < operations.length; i++) {
      const result = new pb.OperationResult();
      const failure = new pb.OperationResultFailure();
      const failureDetails = new pb.TaskFailureDetails();

      failureDetails.setErrortype("EntityTaskNotFound");
      failureDetails.setErrormessage(errorMessage);
      failureDetails.setIsnonretriable(true);

      failure.setFailuredetails(failureDetails);
      result.setFailure(failure);
      results.push(result);
    }

    batchResult.setResultsList(results);
    batchResult.setActionsList([]);

    return batchResult;
  }

  /**
   * Sends the entity batch result to the sidecar.
   */
  private async _sendEntityResult(
    batchResult: pb.EntityBatchResult,
    originalState: StringValue | undefined,
    stub: stubs.TaskHubSidecarServiceClient,
    operationInfos?: pb.OperationInfo[],
    retrySignal?: AbortSignal,
  ): Promise<SettlementResult> {
    // Correlate V2 results even on early rejection. Framework errors can produce zero results.
    if (operationInfos?.length) {
      batchResult.setOperationinfosList(operationInfos.slice(0, batchResult.getResultsList().length));
    }

    if (this._payloads) {
      try {
        await this._payloads.externalize(batchResult, retrySignal);
      } catch (error) {
        if (retrySignal?.aborted || !isPermanentStorageFailure(error)) throw error;
        WorkerLogs.workerError(this._logger, error);

        // A batch-level failure requests redelivery. Roll back all writes and fail each success in place.
        batchResult.setEntitystate(originalState);
        batchResult.clearActionsList();
        // Keep the inline error small: it is serialized once per affected operation.
        const details = new pb.TaskFailureDetails()
          .setErrortype(error.name)
          .setErrormessage(error.message.slice(0, 1024))
          .setIsnonretriable(true);
        for (const result of batchResult.getResultsList()) {
          const success = result.getSuccess();
          if (!success) continue;
          result.setFailure(
            new pb.OperationResultFailure()
              .setFailuredetails(details)
              .setStarttimeutc(success.getStarttimeutc())
              .setEndtimeutc(success.getEndtimeutc()),
          );
        }
      }
    }
    return this._settle(
      () => this._deliverResponse(stub.completeEntityTask.bind(stub), batchResult, retrySignal),
      (error) => WorkerLogs.entityResponseDeliveryFailed(this._logger, error),
    );
  }
}

/**
 * A minimal in-process stand-in for the TaskHubSidecarService client that captures the
 * completion payload instead of sending it over gRPC.
 *
 * @remarks
 * This lets host integrations reuse the worker's existing execution path for a single work
 * item (see {@link TaskHubGrpcWorker.processOrchestratorRequest} and
 * {@link TaskHubGrpcWorker.processEntityBatchRequest}) without opening a gRPC channel. Only the
 * completion/abandon methods used by those execution paths are implemented.
 */
class CapturingSidecarStub {
  orchestratorResponse?: pb.OrchestratorResponse;
  entityResult?: pb.EntityBatchResult;
  /** Set when the execution path abandons the work item (e.g. a version mismatch) rather than completing it. */
  abandoned = false;

  completeOrchestratorTask(
    request: pb.OrchestratorResponse,
    _metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: Empty) => void,
  ): void {
    this.orchestratorResponse = request;
    callback(null, new Empty());
  }

  completeEntityTask(
    request: pb.EntityBatchResult,
    _metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: Empty) => void,
  ): void {
    this.entityResult = request;
    callback(null, new Empty());
  }

  abandonTaskOrchestratorWorkItem(
    _request: pb.AbandonOrchestrationTaskRequest,
    _metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: Empty) => void,
  ): void {
    // Abandon is a no-op for the single-work-item host path: the version-mismatch abandon branch
    // in _executeOrchestratorInternal calls this, but processOrchestratorRequest only surfaces a
    // completion response. Record it so the caller can distinguish an abandoned work item from a
    // genuine "no response produced" failure.
    this.abandoned = true;
    callback(null, new Empty());
  }
}
