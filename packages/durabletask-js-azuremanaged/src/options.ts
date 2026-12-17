// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { TokenCredential } from "@azure/identity";
import * as grpc from "@grpc/grpc-js";
import { DurableTaskAzureManagedConnectionString } from "./connection-string";
import { AccessTokenCache } from "./access-token-cache";
import { getCredentialFromAuthenticationType } from "./credential-factory";
import { getUserAgent } from "./user-agent";
import { ClientRetryOptions, createServiceConfig, DEFAULT_SERVICE_CONFIG } from "./retry-policy";

/**
 * Base options for configuring the Azure-managed Durable Task service.
 * Contains properties common to both client and worker configurations.
 */
abstract class DurableTaskAzureManagedOptionsBase {
  private readonly _defaultResourceId: string = /^(usgov|usdod)/i.test(process.env.REGION_NAME ?? "")
    ? "https://durabletask.azure.us"
    : "https://durabletask.io";
  protected _endpointAddress: string = "";
  protected _taskHubName: string = "";
  protected _credential: TokenCredential | null = null;
  protected _resourceId: string = this._defaultResourceId;
  protected _allowInsecureCredentials: boolean = false;
  protected _tokenRefreshMargin: number = 5 * 60 * 1000; // 5 minutes in milliseconds
  protected _retryOptions: ClientRetryOptions | undefined = undefined;

  /**
   * Gets the endpoint address.
   */
  getEndpointAddress(): string {
    return this._endpointAddress;
  }

  /**
   * Gets the task hub name.
   */
  getTaskHubName(): string {
    return this._taskHubName;
  }

  /**
   * Gets the credential used for authentication.
   */
  getCredential(): TokenCredential | null {
    return this._credential;
  }

  /**
   * Gets the normalized token audience URI (not an Azure Resource Manager resource path).
   * This does not configure the endpoint or credential authority.
   */
  getResourceId(): string {
    return this._resourceId;
  }

  protected resolveResourceId(resourceId?: string | null): string {
    if (resourceId === undefined || resourceId === null || resourceId === "") {
      return this._defaultResourceId;
    }

    const trimmed = resourceId.trim();
    let end = trimmed.length;
    // Scan trailing slashes directly to avoid regex backtracking on long internal slash runs.
    while (end > 0 && trimmed[end - 1] === "/") {
      end--;
    }
    const scopeSuffix = "/.default";
    if (end >= scopeSuffix.length && trimmed.slice(end - scopeSuffix.length, end).toLowerCase() === scopeSuffix) {
      end -= scopeSuffix.length;
      while (end > 0 && trimmed[end - 1] === "/") {
        end--;
      }
    }
    if (end === 0) {
      throw new Error(
        "resourceId (ResourceId) cannot be empty after normalization. Provide a token audience URI, or omit it to use the region default.",
      );
    }
    return trimmed.slice(0, end);
  }

  /**
   * Gets whether insecure credentials are allowed.
   */
  isAllowInsecureCredentials(): boolean {
    return this._allowInsecureCredentials;
  }

  /**
   * Gets the token refresh margin in milliseconds.
   */
  getTokenRefreshMargin(): number {
    return this._tokenRefreshMargin;
  }

  /**
   * Gets the retry options for gRPC calls.
   */
  getRetryOptions(): ClientRetryOptions | undefined {
    return this._retryOptions;
  }

  /**
   * Gets the gRPC service config JSON string, including the retry policy when enabled.
   */
  getServiceConfig(): string {
    if (this._retryOptions) {
      return createServiceConfig(this._retryOptions);
    }
    return DEFAULT_SERVICE_CONFIG;
  }

  /**
   * Parses and normalizes the endpoint URL.
   *
   * @returns The normalized host address for gRPC connection.
   */
  getHostAddress(): string {
    const url = this.getEndpointUrl();
    if (url.protocol === "http:" && !url.port) {
      return `${url.hostname}:80`;
    }
    return url.host;
  }

  private getEndpointUrl(): URL {
    let endpoint = this._endpointAddress.trim();
    if (/\s/.test(endpoint)) {
      throw new Error("Invalid endpoint URL: expected an HTTP(S) URL or a schemeless authority.");
    }

    if (!/^https?:\/\/[^/\\]/i.test(endpoint)) {
      if (/[/?#\\]/.test(endpoint)) {
        throw new Error("Invalid endpoint URL: expected an HTTP(S) URL or a schemeless authority.");
      }
      endpoint = `https://${endpoint}`;
    }

    let url: URL;
    try {
      url = new URL(endpoint);
    } catch (e) {
      throw new Error(`Invalid endpoint URL: ${endpoint}`, { cause: e });
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`Unsupported endpoint scheme '${url.protocol}'. Only HTTP and HTTPS are supported.`);
    }

    if (!url.hostname || url.username || url.password) {
      throw new Error("Invalid endpoint URL: the endpoint must contain a hostname without user information.");
    }

    return url;
  }

  /**
   * Creates a gRPC channel metadata generator.
   * @param callerType The type of caller for user-agent header.
   * @param workerId Optional worker ID (only for workers).
   */
  protected createMetadataGeneratorInternal(callerType: string, workerId?: string): () => Promise<grpc.Metadata> {
    // Create token cache only if credential is not null
    let tokenCache: AccessTokenCache | null = null;
    if (this._credential) {
      this.validateTokenCredentialTransport(this.getEndpointUrl());
      const scope = this._resourceId + "/.default";
      tokenCache = new AccessTokenCache(this._credential, scope, this._tokenRefreshMargin);
    }

    const taskHubName = this._taskHubName;
    const userAgent = getUserAgent(callerType);

    return async (): Promise<grpc.Metadata> => {
      const metadata = new grpc.Metadata();
      metadata.set("taskhub", taskHubName);
      metadata.set("x-user-agent", userAgent);

      // Only add workerid for workers
      if (workerId) {
        metadata.set("workerid", workerId);
      }

      if (tokenCache) {
        const token = await tokenCache.getToken();
        metadata.set("Authorization", `Bearer ${token.token}`);
      }

      return metadata;
    };
  }

  /**
   * Creates gRPC channel credentials based on the configured options.
   * HTTPS endpoints use SSL credentials; HTTP endpoints use insecure credentials.
   * Token credentials over an insecure endpoint require explicit opt-in.
   * Note: Metadata (taskhub, auth token, etc.) is passed per-call via the metadataGenerator
   * rather than being composed into the channel credentials. This ensures consistent behavior
   * across both secure and insecure connections.
   */
  protected createChannelCredentialsInternal(): grpc.ChannelCredentials {
    const endpoint = this.getEndpointUrl();
    this.validateTokenCredentialTransport(endpoint);

    if (endpoint.protocol.toLowerCase() === "https:") {
      return grpc.ChannelCredentials.createSsl();
    }

    return grpc.ChannelCredentials.createInsecure();
  }

  private validateTokenCredentialTransport(endpoint: URL): void {
    if (endpoint.protocol === "http:" && this._credential && !this._allowInsecureCredentials) {
      throw new Error(
        "Token credentials cannot be used with an insecure endpoint unless allowInsecureCredentials(true) is configured.",
      );
    }
  }

  /**
   * Configures base options from a parsed connection string.
   */
  protected configureFromConnectionString(connectionString: DurableTaskAzureManagedConnectionString): void {
    this._endpointAddress = connectionString.getEndpoint();
    this._taskHubName = connectionString.getTaskHubName();
    this._resourceId = this.resolveResourceId(connectionString.getResourceId());

    this._credential = getCredentialFromAuthenticationType(connectionString);
  }
}

/**
 * Options for configuring the Azure-managed Durable Task client.
 */
export class DurableTaskAzureManagedClientOptions extends DurableTaskAzureManagedOptionsBase {
  /**
   * Creates a new instance of DurableTaskAzureManagedClientOptions.
   */
  constructor() {
    super();
  }

  /**
   * Creates a new instance from a connection string.
   */
  static fromConnectionString(connectionString: string): DurableTaskAzureManagedClientOptions {
    const parsedConnectionString = new DurableTaskAzureManagedConnectionString(connectionString);
    return DurableTaskAzureManagedClientOptions.fromParsedConnectionString(parsedConnectionString);
  }

  /**
   * Creates a new instance from a parsed connection string.
   */
  static fromParsedConnectionString(
    connectionString: DurableTaskAzureManagedConnectionString,
  ): DurableTaskAzureManagedClientOptions {
    const options = new DurableTaskAzureManagedClientOptions();
    options.configureFromConnectionString(connectionString);
    return options;
  }

  setEndpointAddress(endpointAddress: string): DurableTaskAzureManagedClientOptions {
    this._endpointAddress = endpointAddress;
    return this;
  }

  setTaskHubName(taskHubName: string): DurableTaskAzureManagedClientOptions {
    this._taskHubName = taskHubName;
    return this;
  }

  setCredential(credential: TokenCredential | null): DurableTaskAzureManagedClientOptions {
    this._credential = credential;
    return this;
  }

  /**
   * Sets the token audience URI, trimming whitespace, trailing slashes and one /.default suffix.
   * Null, undefined or empty selects the REGION_NAME default captured when these options were created:
   * https://durabletask.azure.us for usgov/usdod prefixes (case-insensitive), otherwise https://durabletask.io.
   * @throws Error if a nonempty value becomes empty after normalization.
   */
  setResourceId(resourceId?: string | null): DurableTaskAzureManagedClientOptions {
    this._resourceId = this.resolveResourceId(resourceId);
    return this;
  }

  setAllowInsecureCredentials(allowInsecureCredentials: boolean): DurableTaskAzureManagedClientOptions {
    this._allowInsecureCredentials = allowInsecureCredentials;
    return this;
  }

  setTokenRefreshMargin(tokenRefreshMargin: number): DurableTaskAzureManagedClientOptions {
    this._tokenRefreshMargin = tokenRefreshMargin;
    return this;
  }

  setRetryOptions(retryOptions: ClientRetryOptions): DurableTaskAzureManagedClientOptions {
    this._retryOptions = retryOptions;
    return this;
  }

  /**
   * Creates a gRPC channel metadata generator for per-call metadata.
   * Does NOT include workerid header (client only).
   * This is used for both secure and insecure connections.
   */
  createMetadataGenerator(): () => Promise<grpc.Metadata> {
    return this.createMetadataGeneratorInternal("DurableTaskClient");
  }

  /**
   * Creates gRPC channel credentials for the client.
   * Does NOT include workerid header.
   * For insecure connections, returns just insecure credentials (use createMetadataGenerator for metadata).
   * For secure connections, returns SSL credentials.
   */
  createChannelCredentials(): grpc.ChannelCredentials {
    return this.createChannelCredentialsInternal();
  }
}

/**
 * Options for configuring the Azure-managed Durable Task worker.
 */
export class DurableTaskAzureManagedWorkerOptions extends DurableTaskAzureManagedOptionsBase {
  private _workerId: string;

  /**
   * Creates a new instance of DurableTaskAzureManagedWorkerOptions.
   */
  constructor() {
    super();
    this._workerId = DurableTaskAzureManagedWorkerOptions.generateDefaultWorkerId();
  }

  /**
   * Generates a default worker ID in the format: hostname,pid,uniqueId
   * This matches the .NET format: {MachineName},{ProcessId},{Guid}
   */
  private static generateDefaultWorkerId(): string {
    const os = require("os");
    const crypto = require("crypto");
    const hostname = os.hostname();
    const pid = process.pid;
    const uniqueId = crypto.randomUUID().replace(/-/g, "");
    return `${hostname},${pid},${uniqueId}`;
  }

  /**
   * Creates a new instance from a connection string.
   */
  static fromConnectionString(connectionString: string): DurableTaskAzureManagedWorkerOptions {
    const parsedConnectionString = new DurableTaskAzureManagedConnectionString(connectionString);
    return DurableTaskAzureManagedWorkerOptions.fromParsedConnectionString(parsedConnectionString);
  }

  /**
   * Creates a new instance from a parsed connection string.
   */
  static fromParsedConnectionString(
    connectionString: DurableTaskAzureManagedConnectionString,
  ): DurableTaskAzureManagedWorkerOptions {
    const options = new DurableTaskAzureManagedWorkerOptions();
    options.configureFromConnectionString(connectionString);
    return options;
  }

  /**
   * Gets the worker ID used to identify the worker instance.
   */
  getWorkerId(): string {
    return this._workerId;
  }

  setEndpointAddress(endpointAddress: string): DurableTaskAzureManagedWorkerOptions {
    this._endpointAddress = endpointAddress;
    return this;
  }

  setTaskHubName(taskHubName: string): DurableTaskAzureManagedWorkerOptions {
    this._taskHubName = taskHubName;
    return this;
  }

  setCredential(credential: TokenCredential | null): DurableTaskAzureManagedWorkerOptions {
    this._credential = credential;
    return this;
  }

  /**
   * Sets the token audience URI, trimming whitespace, trailing slashes and one /.default suffix.
   * Null, undefined or empty selects the REGION_NAME default captured when these options were created:
   * https://durabletask.azure.us for usgov/usdod prefixes (case-insensitive), otherwise https://durabletask.io.
   * @throws Error if a nonempty value becomes empty after normalization.
   */
  setResourceId(resourceId?: string | null): DurableTaskAzureManagedWorkerOptions {
    this._resourceId = this.resolveResourceId(resourceId);
    return this;
  }

  setAllowInsecureCredentials(allowInsecureCredentials: boolean): DurableTaskAzureManagedWorkerOptions {
    this._allowInsecureCredentials = allowInsecureCredentials;
    return this;
  }

  setTokenRefreshMargin(tokenRefreshMargin: number): DurableTaskAzureManagedWorkerOptions {
    this._tokenRefreshMargin = tokenRefreshMargin;
    return this;
  }

  /**
   * Sets the worker ID used to identify the worker instance.
   */
  setWorkerId(workerId: string): DurableTaskAzureManagedWorkerOptions {
    this._workerId = workerId;
    return this;
  }

  /**
   * Creates a gRPC channel metadata generator for per-call metadata.
   * Includes workerid header (worker only).
   * This is used for both secure and insecure connections.
   */
  createMetadataGenerator(): () => Promise<grpc.Metadata> {
    return this.createMetadataGeneratorInternal("DurableTaskWorker", this._workerId);
  }

  /**
   * Creates gRPC channel credentials for the worker.
   * Includes workerid header.
   * For insecure connections, returns just insecure credentials (use createMetadataGenerator for metadata).
   * For secure connections, returns SSL credentials.
   */
  createChannelCredentials(): grpc.ChannelCredentials {
    return this.createChannelCredentialsInternal();
  }
}
