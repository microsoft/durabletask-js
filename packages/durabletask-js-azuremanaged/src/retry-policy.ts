// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { status as GrpcStatus, type MethodConfig } from "@grpc/grpc-js";

/**
 * Maximum total attempts by default, including the initial call.
 * Matches the default channel limit in @grpc/grpc-js.
 */
export const DEFAULT_MAX_ATTEMPTS = 5;

/**
 * Default initial backoff in milliseconds.
 */
export const DEFAULT_INITIAL_BACKOFF_MS = 50;

/**
 * Default maximum backoff in milliseconds.
 */
export const DEFAULT_MAX_BACKOFF_MS = 250;

/**
 * Default backoff multiplier for exponential backoff.
 */
export const DEFAULT_BACKOFF_MULTIPLIER = 2;

/**
 * Options used to configure retries when making calls to the Scheduler.
 */
export interface ClientRetryOptions {
  /**
   * Maximum retries after the initial call. Must be a non-negative safe integer.
   * Defaults to 4 (5 total attempts). Set to 0 to omit the retry policy.
   */
  maxRetries?: number;

  /**
   * The initial backoff in milliseconds.
   */
  initialBackoffMs?: number;

  /**
   * The maximum backoff in milliseconds.
   */
  maxBackoffMs?: number;

  /**
   * The backoff multiplier for exponential backoff.
   */
  backoffMultiplier?: number;

  /**
   * The list of gRPC status codes that can be retried.
   * Default is [UNAVAILABLE].
   */
  retryableStatusCodes?: GrpcStatus[];
}

/**
 * Converts a gRPC status code to its string name for use in service config.
 * Ref: https://grpc.io/docs/guides/status-codes/
 */
function statusCodeToName(code: GrpcStatus): string {
  const statusNames: Record<number, string> = {
    [GrpcStatus.OK]: "OK",
    [GrpcStatus.CANCELLED]: "CANCELLED",
    [GrpcStatus.UNKNOWN]: "UNKNOWN",
    [GrpcStatus.INVALID_ARGUMENT]: "INVALID_ARGUMENT",
    [GrpcStatus.DEADLINE_EXCEEDED]: "DEADLINE_EXCEEDED",
    [GrpcStatus.NOT_FOUND]: "NOT_FOUND",
    [GrpcStatus.ALREADY_EXISTS]: "ALREADY_EXISTS",
    [GrpcStatus.PERMISSION_DENIED]: "PERMISSION_DENIED",
    [GrpcStatus.RESOURCE_EXHAUSTED]: "RESOURCE_EXHAUSTED",
    [GrpcStatus.FAILED_PRECONDITION]: "FAILED_PRECONDITION",
    [GrpcStatus.ABORTED]: "ABORTED",
    [GrpcStatus.OUT_OF_RANGE]: "OUT_OF_RANGE",
    [GrpcStatus.UNIMPLEMENTED]: "UNIMPLEMENTED",
    [GrpcStatus.INTERNAL]: "INTERNAL",
    [GrpcStatus.UNAVAILABLE]: "UNAVAILABLE",
    [GrpcStatus.DATA_LOSS]: "DATA_LOSS",
    [GrpcStatus.UNAUTHENTICATED]: "UNAUTHENTICATED",
  };
  return statusNames[code] ?? "UNKNOWN";
}

/**
 * Creates a gRPC service config for all methods.
 *
 * @param options Optional retry options. If not provided, uses defaults.
 * @returns A JSON string representing the service config.
 * @throws RangeError if maxRetries is not a non-negative safe integer.
 */
export function createServiceConfig(options?: ClientRetryOptions): string {
  const maxRetries = options?.maxRetries;
  if (maxRetries !== undefined && (!Number.isSafeInteger(maxRetries) || maxRetries < 0)) {
    throw new RangeError("maxRetries must be a non-negative safe integer");
  }

  // gRPC counts the initial call and rejects retry policies with fewer than two attempts.
  const maxAttempts = maxRetries === undefined ? DEFAULT_MAX_ATTEMPTS : maxRetries + 1;
  const methodConfig: MethodConfig = { name: [{ service: "" }] };
  if (maxAttempts >= 2) {
    const initialBackoffMs = options?.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
    const maxBackoffMs = options?.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;

    // Always include UNAVAILABLE to match the .NET SDK.
    const statusCodes = new Set(options?.retryableStatusCodes);
    statusCodes.add(GrpcStatus.UNAVAILABLE);

    methodConfig.retryPolicy = {
      maxAttempts,
      initialBackoff: `${initialBackoffMs / 1000}s`,
      maxBackoff: `${maxBackoffMs / 1000}s`,
      backoffMultiplier: options?.backoffMultiplier ?? DEFAULT_BACKOFF_MULTIPLIER,
      retryableStatusCodes: Array.from(statusCodes, statusCodeToName),
    };
  }

  return JSON.stringify({ methodConfig: [methodConfig] });
}

/**
 * The default service config JSON string with retry policy.
 * Applies retry policy to all gRPC methods with:
 * - Max 5 attempts (1 initial call and up to 4 retries)
 * - Initial backoff: 50ms
 * - Max backoff: 250ms
 * - Backoff multiplier: 2
 * - Retries only on UNAVAILABLE status
 */
export const DEFAULT_SERVICE_CONFIG = createServiceConfig();
