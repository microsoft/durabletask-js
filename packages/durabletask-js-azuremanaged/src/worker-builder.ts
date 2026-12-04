// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { TokenCredential } from "@azure/identity";
import * as grpc from "@grpc/grpc-js";
import { DurableTaskAzureManagedWorkerOptions } from "./options";
import {
  TaskHubGrpcWorker,
  TOrchestrator,
  TActivity,
  TInput,
  TOutput,
  EntityFactory,
  Logger,
  ConsoleLogger,
  VersioningOptions,
  WorkItemFilters,
  PayloadStorageOptions,
} from "@microsoft/durabletask-js";

/**
 * Builder for creating DurableTaskWorker instances that connect to Azure-managed Durable Task service.
 * This class provides various methods to create and configure workers using either connection strings or explicit parameters.
 */
export class DurableTaskAzureManagedWorkerBuilder {
  private _options: DurableTaskAzureManagedWorkerOptions;
  private _grpcChannelOptions: grpc.ChannelOptions = {};
  private _orchestrators: { name?: string; fn: TOrchestrator; version?: string }[] = [];
  private _activities: { name?: string; fn: TActivity<TInput, TOutput>; version?: string }[] = [];
  private _entities: { name?: string; factory: EntityFactory }[] = [];
  private _logger: Logger = new ConsoleLogger();
  private _shutdownTimeoutMs?: number;
  private _silentDisconnectTimeoutMs?: number;
  private _channelRecreateFailureThreshold?: number;
  private _reconnectOnUnconfirmedAbandonment = true;
  private _versioning?: VersioningOptions;
  private _workItemFilters?: WorkItemFilters | "auto";
  private _payloads?: PayloadStorageOptions;

  /**
   * Creates a new instance of DurableTaskAzureManagedWorkerBuilder.
   */
  constructor() {
    this._options = new DurableTaskAzureManagedWorkerOptions();
  }

  /**
   * Configures the builder using a connection string.
   * This replaces the Azure-managed connection options. Worker registrations and builder-level settings are
   * preserved. Call connection option setters after this method.
   *
   * @param connectionString The connection string for Azure-managed Durable Task service.
   * @returns This builder instance.
   * @throws Error if connectionString is null or undefined.
   */
  connectionString(connectionString: string): DurableTaskAzureManagedWorkerBuilder {
    if (!connectionString) {
      throw new Error("connectionString must not be null or empty");
    }

    this._options = DurableTaskAzureManagedWorkerOptions.fromConnectionString(connectionString);
    return this;
  }

  /**
   * Configures the builder using explicit parameters.
   *
   * @param endpoint The endpoint address for Azure-managed Durable Task service.
   * @param taskHubName The name of the task hub to connect to.
   * @param credential The token credential for authentication, or null for anonymous access.
   * @returns This builder instance.
   * @throws Error if endpoint or taskHubName is null or undefined.
   */
  endpoint(
    endpoint: string,
    taskHubName: string,
    credential?: TokenCredential | null,
  ): DurableTaskAzureManagedWorkerBuilder {
    if (!endpoint) {
      throw new Error("endpoint must not be null or empty");
    }
    if (!taskHubName) {
      throw new Error("taskHubName must not be null or empty");
    }

    this._options
      .setEndpointAddress(endpoint)
      .setTaskHubName(taskHubName)
      .setCredential(credential ?? null);

    return this;
  }

  /**
   * Sets the token audience URI for authentication, not an Azure Resource Manager resource path.
   * Normalizes whitespace, trailing slashes and one /.default suffix.
   * Does not change the endpoint or credential authority.
   *
   * @param resourceId The audience URI. Null, undefined or empty uses the default captured when
   * the connection options were created: https://durabletask.azure.us for REGION_NAME starting
   * with usgov/usdod (case-insensitive), otherwise https://durabletask.io.
   * @returns This builder instance.
   * @throws Error if a nonempty value becomes empty after normalization.
   */
  resourceId(resourceId?: string | null): DurableTaskAzureManagedWorkerBuilder {
    this._options.setResourceId(resourceId);
    return this;
  }

  /**
   * Sets the token refresh margin.
   *
   * @param marginMs The token refresh margin in milliseconds.
   * @returns This builder instance.
   */
  tokenRefreshMargin(marginMs: number): DurableTaskAzureManagedWorkerBuilder {
    this._options.setTokenRefreshMargin(marginMs);
    return this;
  }

  /**
   * Sets the worker ID used to identify this worker instance.
   * Default value is: hostname,pid,uniqueId
   *
   * @param workerId The worker ID.
   * @returns This builder instance.
   */
  workerId(workerId: string): DurableTaskAzureManagedWorkerBuilder {
    this._options.setWorkerId(workerId);
    return this;
  }

  /**
   * Sets whether insecure credentials are allowed.
   *
   * @param allowInsecure True to allow insecure credentials.
   * @returns This builder instance.
   */
  allowInsecureCredentials(allowInsecure: boolean): DurableTaskAzureManagedWorkerBuilder {
    this._options.setAllowInsecureCredentials(allowInsecure);
    return this;
  }

  /**
   * Sets additional gRPC channel options.
   *
   * @param options The gRPC channel options.
   * @returns This builder instance.
   */
  grpcChannelOptions(options: grpc.ChannelOptions): DurableTaskAzureManagedWorkerBuilder {
    this._grpcChannelOptions = options;
    return this;
  }

  /**
   * Registers an orchestrator function with the worker.
   *
   * @param fn The orchestrator function.
   * @param version Registration version; omitted or empty means unversioned.
   * @returns This builder instance.
   */
  addOrchestrator(fn: TOrchestrator, version?: string): DurableTaskAzureManagedWorkerBuilder {
    this._orchestrators.push({ fn, version });
    return this;
  }

  /**
   * Registers a named orchestrator function with the worker.
   *
   * @param name The name of the orchestrator.
   * @param fn The orchestrator function.
   * @param version Registration version; omitted or empty means unversioned.
   * @returns This builder instance.
   */
  addNamedOrchestrator(name: string, fn: TOrchestrator, version?: string): DurableTaskAzureManagedWorkerBuilder {
    this._orchestrators.push({ name, fn, version });
    return this;
  }

  /**
   * Registers an activity function with the worker.
   *
   * @param fn The activity function.
   * @param version Registration version; omitted or empty means unversioned.
   * @returns This builder instance.
   */
  addActivity(fn: TActivity<TInput, TOutput>, version?: string): DurableTaskAzureManagedWorkerBuilder {
    this._activities.push({ fn, version });
    return this;
  }

  /**
   * Registers a named activity function with the worker.
   *
   * @param name The name of the activity.
   * @param fn The activity function.
   * @param version Registration version; omitted or empty means unversioned.
   * @returns This builder instance.
   */
  addNamedActivity(
    name: string,
    fn: TActivity<TInput, TOutput>,
    version?: string,
  ): DurableTaskAzureManagedWorkerBuilder {
    this._activities.push({ name, fn, version });
    return this;
  }

  /**
   * Registers an entity factory with the worker.
   * The entity name is derived from the factory function name.
   *
   * @param factory The entity factory function.
   * @returns This builder instance.
   */
  addEntity(factory: EntityFactory): DurableTaskAzureManagedWorkerBuilder {
    this._entities.push({ factory });
    return this;
  }

  /**
   * Registers a named entity factory with the worker.
   *
   * @param name The name of the entity.
   * @param factory The entity factory function.
   * @returns This builder instance.
   */
  addNamedEntity(name: string, factory: EntityFactory): DurableTaskAzureManagedWorkerBuilder {
    this._entities.push({ name, factory });
    return this;
  }

  /**
   * Sets the logger to use for logging.
   * Defaults to ConsoleLogger.
   *
   * @param logger The logger instance.
   * @returns This builder instance.
   */
  logger(logger: Logger): DurableTaskAzureManagedWorkerBuilder {
    this._logger = logger;
    return this;
  }

  /**
   * Sets the shutdown timeout in milliseconds.
   * This is the maximum time to wait for pending work items to complete during shutdown.
   * Defaults to 30000 (30 seconds).
   *
   * @param timeoutMs The shutdown timeout in milliseconds.
   * @returns This builder instance.
   */
  shutdownTimeout(timeoutMs: number): DurableTaskAzureManagedWorkerBuilder {
    this._shutdownTimeoutMs = timeoutMs;
    return this;
  }

  /**
   * Sets the maximum time between work-item stream messages before reconnecting.
   * Health pings reset this deadline. Defaults to 120000 (2 minutes).
   * Non-positive values disable detection.
   * Set this to 0 when connecting to a sidecar that does not emit health-ping work items.
   *
   * @param timeoutMs The silent disconnect timeout in milliseconds.
   * @returns This builder instance.
   */
  silentDisconnectTimeout(timeoutMs: number): DurableTaskAzureManagedWorkerBuilder {
    this._silentDisconnectTimeoutMs = timeoutMs;
    return this;
  }

  /**
   * Sets the consecutive likely-poisoned failure threshold for recreating the gRPC channel.
   * Defaults to 5. Non-positive values disable channel recreation.
   *
   * @param threshold The channel recreation failure threshold.
   * @returns This builder instance.
   */
  channelRecreateFailureThreshold(threshold: number): DurableTaskAzureManagedWorkerBuilder {
    this._channelRecreateFailureThreshold = threshold;
    return this;
  }

  /** Drain and reconnect the affected stream after unconfirmed abandonment. Defaults to true for DTS. */
  reconnectOnUnconfirmedAbandonment(enabled: boolean): DurableTaskAzureManagedWorkerBuilder {
    this._reconnectOnUnconfirmedAbandonment = enabled;
    return this;
  }

  /**
   * Configures versioning options for the worker.
   * This allows filtering orchestrations by version using different match strategies.
   *
   * @param options The versioning options including version, matchStrategy, and failureStrategy.
   * @returns This builder instance.
   */
  versioning(options: VersioningOptions): DurableTaskAzureManagedWorkerBuilder {
    this._versioning = options;
    return this;
  }

  /**
   * Enables work item filters for the worker.
   * When called without arguments, filters are auto-generated from the registered
   * orchestrations, activities, and entities.
   * When called with a WorkItemFilters object, those specific filters are used.
   * By default (when not called), no filters are sent and the worker processes all work items.
   *
   * @param filters Optional explicit filters. Omit to auto-generate from registry.
   * @returns This builder instance.
   */
  useWorkItemFilters(filters?: WorkItemFilters): DurableTaskAzureManagedWorkerBuilder {
    this._workItemFilters = filters ?? "auto";
    return this;
  }

  /** Enables payload hydration, externalization and the reserved auto-purge tasks. */
  useExternalizedPayloads(options: PayloadStorageOptions): DurableTaskAzureManagedWorkerBuilder {
    this._payloads = options;
    return this;
  }

  /**
   * Builds and returns a configured TaskHubGrpcWorker.
   *
   * @returns A new configured TaskHubGrpcWorker instance.
   */
  build(): TaskHubGrpcWorker {
    const hostAddress = this._options.getHostAddress();
    const channelCredentials = this._options.createChannelCredentials();
    const metadataGenerator = this._options.createMetadataGenerator();

    const defaultOptions: grpc.ChannelOptions = {
      "grpc.primary_user_agent": "durabletask-js-azuremanaged",
      "grpc.enable_retries": 1,
      "grpc.service_config": this._options.getServiceConfig(),
    };

    const combinedOptions = {
      ...defaultOptions,
      ...this._grpcChannelOptions,
    };

    // Use the core TaskHubGrpcWorker with options-based constructor
    const worker = new TaskHubGrpcWorker({
      hostAddress,
      options: combinedOptions,
      useTLS: true,
      credentials: channelCredentials,
      metadataGenerator,
      logger: this._logger,
      shutdownTimeoutMs: this._shutdownTimeoutMs,
      silentDisconnectTimeoutMs: this._silentDisconnectTimeoutMs,
      channelRecreateFailureThreshold: this._channelRecreateFailureThreshold,
      reconnectOnUnconfirmedAbandonment: this._reconnectOnUnconfirmedAbandonment,
      versioning: this._versioning,
      workItemFilters: this._workItemFilters,
      payloads: this._payloads,
      // DTS natively supports long timers, matching the Python Azure-managed worker.
      maximumTimerIntervalMs: null,
    });

    // Register all orchestrators
    for (const { name, fn, version } of this._orchestrators) {
      if (name) {
        worker.addNamedOrchestrator(name, fn, version);
      } else {
        worker.addOrchestrator(fn, version);
      }
    }

    // Register all activities
    for (const { name, fn, version } of this._activities) {
      if (name) {
        worker.addNamedActivity(name, fn, version);
      } else {
        worker.addActivity(fn, version);
      }
    }

    // Register all entities
    for (const { name, factory } of this._entities) {
      if (name) {
        worker.addNamedEntity(name, factory);
      } else {
        worker.addEntity(factory);
      }
    }

    return worker;
  }
}

/**
 * Creates an Azure-managed Durable Task worker builder using a connection string.
 *
 * @param connectionString The connection string for Azure-managed Durable Task service.
 * @returns A new DurableTaskAzureManagedWorkerBuilder instance.
 * @throws Error if connectionString is null or undefined.
 */
export function createAzureManagedWorkerBuilder(connectionString: string): DurableTaskAzureManagedWorkerBuilder;

/**
 * Creates an Azure-managed Durable Task worker builder using explicit parameters.
 *
 * @param endpoint The endpoint address for Azure-managed Durable Task service.
 * @param taskHubName The name of the task hub to connect to.
 * @param credential The token credential for authentication, or null for anonymous access.
 * @param resourceId Optional token audience URI. Uses the per-instance REGION_NAME default when omitted or empty.
 * Configure authority on the supplied credential, independently of this audience and the endpoint.
 * @returns A new DurableTaskAzureManagedWorkerBuilder instance.
 * @throws Error if endpoint or taskHubName is null or undefined.
 */
export function createAzureManagedWorkerBuilder(
  endpoint: string,
  taskHubName: string,
  credential?: TokenCredential | null,
  resourceId?: string | null,
): DurableTaskAzureManagedWorkerBuilder;

export function createAzureManagedWorkerBuilder(
  endpointOrConnectionString: string,
  taskHubName?: string,
  credential?: TokenCredential | null,
  resourceId?: string | null,
): DurableTaskAzureManagedWorkerBuilder {
  const builder = new DurableTaskAzureManagedWorkerBuilder();

  if (taskHubName !== undefined) {
    // Called with (endpoint, taskHubName, credential?, resourceId?)
    return builder.endpoint(endpointOrConnectionString, taskHubName, credential).resourceId(resourceId);
  } else {
    // Called with (connectionString)
    return builder.connectionString(endpointOrConnectionString);
  }
}
