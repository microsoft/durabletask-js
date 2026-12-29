// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { OrchestrationState, OrchestrationStatus } from "@microsoft/durabletask-js";

/**
 * The runtime status of an orchestration instance (classic Durable Functions v3 shape).
 */
export enum OrchestrationRuntimeStatus {
  Running = "Running",
  Completed = "Completed",
  ContinuedAsNew = "ContinuedAsNew",
  Failed = "Failed",
  Canceled = "Canceled",
  Terminated = "Terminated",
  Pending = "Pending",
  Suspended = "Suspended",
}

/** Fields used to construct a {@link DurableOrchestrationStatus}. */
export interface DurableOrchestrationStatusInit {
  name: string;
  instanceId: string;
  createdTime: Date;
  lastUpdatedTime: Date;
  input: unknown;
  output: unknown;
  runtimeStatus: OrchestrationRuntimeStatus;
  customStatus?: unknown;
  history?: unknown[];
}

/**
 * Represents the status of a durable orchestration instance, matching the classic Durable Functions
 * v3 `DurableOrchestrationStatus` shape. Returned by {@link DurableFunctionsClient.getStatus}.
 */
export class DurableOrchestrationStatus {
  readonly name: string;
  readonly instanceId: string;
  readonly createdTime: Date;
  readonly lastUpdatedTime: Date;
  readonly input: unknown;
  readonly output: unknown;
  readonly runtimeStatus: OrchestrationRuntimeStatus;
  readonly customStatus?: unknown;
  readonly history?: unknown[];

  constructor(init: DurableOrchestrationStatusInit) {
    this.name = init.name;
    this.instanceId = init.instanceId;
    this.createdTime = init.createdTime;
    this.lastUpdatedTime = init.lastUpdatedTime;
    this.input = init.input;
    this.output = init.output;
    this.runtimeStatus = init.runtimeStatus;
    this.customStatus = init.customStatus;
    this.history = init.history;
  }
}

/** Maps the core {@link OrchestrationStatus} enum to the classic v3 {@link OrchestrationRuntimeStatus}. */
export function toOrchestrationRuntimeStatus(status: OrchestrationStatus): OrchestrationRuntimeStatus {
  switch (status) {
    case OrchestrationStatus.RUNNING:
      return OrchestrationRuntimeStatus.Running;
    case OrchestrationStatus.COMPLETED:
      return OrchestrationRuntimeStatus.Completed;
    case OrchestrationStatus.CONTINUED_AS_NEW:
      return OrchestrationRuntimeStatus.ContinuedAsNew;
    case OrchestrationStatus.FAILED:
      return OrchestrationRuntimeStatus.Failed;
    case OrchestrationStatus.CANCELED:
      return OrchestrationRuntimeStatus.Canceled;
    case OrchestrationStatus.TERMINATED:
      return OrchestrationRuntimeStatus.Terminated;
    case OrchestrationStatus.PENDING:
      return OrchestrationRuntimeStatus.Pending;
    case OrchestrationStatus.SUSPENDED:
      return OrchestrationRuntimeStatus.Suspended;
    default:
      return OrchestrationRuntimeStatus.Pending;
  }
}

/**
 * Maps a classic v3 {@link OrchestrationRuntimeStatus} back to the core {@link OrchestrationStatus}.
 * @throws {TypeError} If `status` is not an exact, case-sensitive {@link OrchestrationRuntimeStatus} value.
 */
export function fromOrchestrationRuntimeStatus(status: OrchestrationRuntimeStatus): OrchestrationStatus {
  switch (status) {
    case OrchestrationRuntimeStatus.Running:
      return OrchestrationStatus.RUNNING;
    case OrchestrationRuntimeStatus.Completed:
      return OrchestrationStatus.COMPLETED;
    case OrchestrationRuntimeStatus.ContinuedAsNew:
      return OrchestrationStatus.CONTINUED_AS_NEW;
    case OrchestrationRuntimeStatus.Failed:
      return OrchestrationStatus.FAILED;
    case OrchestrationRuntimeStatus.Canceled:
      return OrchestrationStatus.CANCELED;
    case OrchestrationRuntimeStatus.Terminated:
      return OrchestrationStatus.TERMINATED;
    case OrchestrationRuntimeStatus.Suspended:
      return OrchestrationStatus.SUSPENDED;
    case OrchestrationRuntimeStatus.Pending:
      return OrchestrationStatus.PENDING;
  }
  throw new TypeError(`Invalid orchestration runtime status: '${String(status)}'.`);
}

/**
 * Maps a core {@link OrchestrationState} into the classic v3 {@link DurableOrchestrationStatus}.
 *
 * Payloads are deserialized with `JSON.parse`, matching the plain-JSON wire contract the core client
 * and worker use.
 *
 * @param state - The core orchestration state to map.
 * @param history - Optional execution history to attach (see {@link DurableFunctionsClient.getStatus}
 *   `showHistory`). The entries are core `HistoryEvent`s; the consolidated gRPC path surfaces those
 *   rather than the classic .NET extension's history shape (v3 types `history` as `Array<unknown>`).
 * @param includeInput - When `false`, the top-level `input` is omitted (maps to v3's `showInput`,
 *   which suppresses only the input while still returning output/custom status). Defaults to `true`.
 */
export function toDurableOrchestrationStatus(
  state: OrchestrationState,
  history?: unknown[],
  includeInput = true,
): DurableOrchestrationStatus {
  return new DurableOrchestrationStatus({
    name: state.name,
    instanceId: state.instanceId,
    createdTime: state.createdAt,
    lastUpdatedTime: state.lastUpdatedAt,
    input: includeInput ? parseJson(state.serializedInput) : undefined,
    output: parseJson(state.serializedOutput),
    runtimeStatus: toOrchestrationRuntimeStatus(state.runtimeStatus),
    customStatus: parseJson(state.serializedCustomStatus),
    history,
  });
}

/**
 * @hidden
 * Deserializes a serialized payload as JSON, tolerating non-JSON strings.
 *
 * @remarks
 * `undefined`/`""` yield `undefined`. Successful orchestrations carry JSON payloads, but a FAILED
 * instance's `serializedOutput` is a plain error string (e.g. `"TaskFailedError: Activity task #1
 * failed"`). Parsing that with `JSON.parse` throws a `SyntaxError`, which previously broke enumerating
 * all instances (`getStatusAll` → HTTP 400). When parsing fails, return the raw string unchanged.
 */
function parseJson(value: string | undefined): unknown {
  if (value === undefined || value === "") {
    return undefined;
  }
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
