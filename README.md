# Durable Task SDK for JavaScript/TypeScript

[![Build status](https://github.com/microsoft/durabletask-js/actions/workflows/validate-build.yml/badge.svg)](https://github.com/microsoft/durabletask-js/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

This repo contains a JavaScript/TypeScript SDK for use with the [Azure Durable Task Scheduler](https://github.com/Azure/Durable-Task-Scheduler). With this SDK, you can define, schedule, and manage durable orchestrations using ordinary TypeScript/JavaScript code.

> Note that the core `@microsoft/durabletask-js` package does **not** provide the [Azure Durable Functions](https://learn.microsoft.com/azure/azure-functions/durable/durable-functions-overview) programming model, decorators, or worker-indexing metadata — it exposes low-level TaskHubSidecarService gRPC/protobuf helpers that host integrations can reuse (Node.js 22+). For the Azure Durable Functions programming model on the gRPC core, this repository also contains the **`durable-functions`** provider package under [`packages/azure-functions-durable`](./packages/azure-functions-durable). The classic v3 (extension-HTTP) predecessor lives at [azure-functions-durable-js](https://github.com/Azure/azure-functions-durable-js).

## Low-level host integration APIs

Host integrations that already own trigger metadata and transport encoding can depend on the `@microsoft/durabletask-js` package directly. `TaskHubGrpcWorker` registers orchestrators, activities, and entities, and can process raw TaskHubSidecarService protobuf payloads without starting the long-running gRPC worker loop:

```typescript
const worker = new TaskHubGrpcWorker();
worker.addOrchestrator(myOrchestrator);
worker.addActivity(myActivity);
worker.addEntity(myEntity);

const orchestrationResponseBytes = await worker.processOrchestratorRequest(orchestrationRequestBytes);
const entityResponseBytes = await worker.processEntityBatchRequest(entityBatchRequestBytes);
```

`TaskHubGrpcClient` already exposes orchestration start/query/event/terminate/suspend/resume/purge APIs and entity signal/read/query/clean APIs through its existing `hostAddress` and `metadataGenerator` options. Host integrations that need task-hub routing metadata should provide it through `metadataGenerator`, keeping host-specific metadata policy outside the core client. Azure-managed scheduler connection strings remain in `@microsoft/durabletask-js-azuremanaged`.

## Large payloads

Clients and workers can opt into transparent external payload storage with the `payloads`
option. The optional [`@microsoft/durabletask-js-azureblob`](./packages/durabletask-js-azureblob)
package implements .NET-compatible Azure Blob tokens and UTF-8/gzip storage. The default
externalization threshold is 256 KiB (inclusive); the maximum payload size is 10 MiB.
Core users do not acquire Azure Storage dependencies; payload transport remains opt-in.

Configure all participating clients and workers before storing externalized payloads.
Azure-managed builders expose `.useExternalizedPayloads({ store })`. Cleanup is separately
opt-in through `client.setLargePayloadAutoPurge(true)` and requires a supporting DTS backend.
Single-instance purges now route ordinary/entity IDs correctly even without payload storage.
See the package's [configuration, interoperability, and cleanup contract](./packages/durabletask-js-azureblob/README.md).

Permanent output storage or size-limit failures produce non-retriable activity and orchestration
failures. For entity batches (V1/V2), the worker restores the original state or payload reference,
discards outgoing actions, and replaces successes with non-retriable operation failures. Existing
operation failures are preserved.

Workers abandon acquired queue work items on payload download failures or transient upload errors.
Release is awaited with bounded gRPC retries and the original work item's cancellation signal;
release failures are logged, and shutdown prevents late sends. For these errors, tokenless host APIs
(`processOrchestratorRequest` and `processEntityBatchRequest`) reject with the original storage
error so the host can apply its own retry policy.

All unary client operations share the same payload and metadata pipeline. Only actual scheduler
RPC failures enter operation-specific error translation or retry; storage and metadata errors
propagate unchanged. Completion waits retry scheduler deadlines with fresh metadata, without
re-uploading the request or retrying response hydration. Cancellation stops RPCs and retry backoff.

## Long durable timers

`createTimer(Date | seconds)` has no SDK-imposed total-duration cap. Like the Python SDK,
core workers default to three-day backend segments, including durable retry delays. A ten-day
timer uses 3 + 3 + 3 + 1 day segments but remains one logical `TimerTask`.

| Entry point | Timer behavior |
| --- | --- |
| Core `TaskHubGrpcWorker` / `TestOrchestrationWorker` | Three-day default |
| Azure-managed worker builder | Explicitly native timers; DTS supports long timers |
| `durable-functions` worker / `runOrchestrator` | Inherits the core three-day default |

Core `TaskHubGrpcWorker({ maximumTimerIntervalMs })` and
`TestOrchestrationWorker(backend, { maximumTimerIntervalMs })` accept the Python-equivalent
interval override in milliseconds. Omit it for three days; `null`, zero, or negative values
disable segmentation. Values must be finite. Python's `timedelta` supports microseconds;
JavaScript `Date` supports milliseconds, so positive fractions are rounded up to whole milliseconds.
Functions exposes no timer configuration and also segments when connected to DTS, as in Python;
there is no backend detection. Native in-memory timers still have Node.js's approximately
24.9-day timeout limit when segmentation is disabled.

**Cancellation change:** `timer.cancel()` now returns `true` on first cancellation and `false`
when already terminal. It removes the current segment, marks the timer canceled and complete
(`isCanceled`, `isComplete`, `isCompleted`), and notifies its parent; cancellation is not failure.
`timer.getResult()` and `timer.result` throw `TaskCancelledError` after cancellation. For timers,
`result` now aliases `getResult()` even while pending or failed. A canceled timer can win `whenAny`;
inspect `isCanceled` before reading its result. `whenAll` counts timer cancellation as terminal and
propagates the error when collecting final child results, which can throw from `cancel()` or
a sibling's completion callback. Do not yield a canceled timer expecting success.
If that callback throws, do not catch it and reuse the `whenAll` group or its parents:
the group can already be marked complete without a result and without notifying its parent.
Like Python, `getResult()` rejects this uninitialized result instead of treating it as success.
That group does not notify its own parents, but other groups observing the same child
are still notified. If multiple completion callbacks throw, their errors are surfaced
together in an `AggregateError`.
Custom `Task` subclasses now have their completed `getResult()` accessor called on each yield
instead of reading the raw result field. Accessors must be replay-safe; thrown errors fail execution.

**Rollout:** both the core default and cancellation semantics intentionally change to match Python.
Existing single native timer histories replay at their recorded final deadline, but changed
cancellation branching can affect replay. Avoid mixed versions; drain affected instances or use
a new task hub before changing intervals, rolling back, or switching providers.

## npm packages

The following npm packages are available for download.

| Name             | Latest version                                                                                                                                              | Description                                                                                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core SDK         | [![npm version](https://img.shields.io/npm/v/@microsoft/durabletask-js)](https://www.npmjs.com/package/@microsoft/durabletask-js)                           | Core Durable Task SDK for JavaScript/TypeScript.                                                                                                                                |
| AzureManaged SDK | [![npm version](https://img.shields.io/npm/v/@microsoft/durabletask-js-azuremanaged)](https://www.npmjs.com/package/@microsoft/durabletask-js-azuremanaged) | Azure-managed [Durable Task Scheduler](https://learn.microsoft.com/azure/azure-functions/durable/durable-functions-task-scheduler) support for the Durable Task JavaScript SDK. |

## Prerequisites

- [Node.js](https://nodejs.org/) 22 or higher
- An [Azure Durable Task Scheduler](https://learn.microsoft.com/azure/azure-functions/durable/durable-functions-task-scheduler) instance, or the [DTS Emulator](https://github.com/Azure/Durable-Task-Scheduler) for local development

## Usage with the Durable Task Scheduler

This SDK can be used with the [Durable Task Scheduler](https://learn.microsoft.com/azure/azure-functions/durable/durable-functions-task-scheduler), a managed backend for running durable orchestrations in Azure.

To get started, install the npm packages:

```sh
npm install @microsoft/durabletask-js @microsoft/durabletask-js-azuremanaged
```

Core SDK orchestrators can use `function*` or `async function*`. In both forms, `yield` durable
tasks so the runtime can suspend and resume the orchestration, as in this "Hello, cities" example.

```typescript
import { ActivityContext, OrchestrationContext, TOrchestrator } from "@microsoft/durabletask-js";
import { createAzureManagedClient, createAzureManagedWorkerBuilder } from "@microsoft/durabletask-js-azuremanaged";

// Define an activity function
const sayHello = async (_: ActivityContext, name: string): Promise<string> => {
  return `Hello, ${name}!`;
};

// Define an orchestrator function
const helloCities: TOrchestrator = async function* (ctx: OrchestrationContext): any {
  const result1 = yield ctx.callActivity(sayHello, "Tokyo");
  const result2 = yield ctx.callActivity(sayHello, "London");
  const result3 = yield ctx.callActivity(sayHello, "Seattle");
  return [result1, result2, result3];
};

// Create client and worker using a connection string
const connectionString = process.env.DURABLE_TASK_SCHEDULER_CONNECTION_STRING!;
const client = createAzureManagedClient(connectionString);
const worker = createAzureManagedWorkerBuilder(connectionString)
  .addOrchestrator(helloCities)
  .addActivity(sayHello)
  .build();

// Start the worker and schedule an orchestration
await worker.start();
const id = await client.scheduleNewOrchestration(helloCities);
const state = await client.waitForOrchestrationCompletion(id, true, 60);
console.log(`Result: ${state?.serializedOutput}`);
```

### Cancelling client waits

`TaskHubGrpcClient.waitForOrchestrationStart()` and `waitForOrchestrationCompletion()` accept
an optional fourth `AbortSignal` argument:

```typescript
const controller = new AbortController();
const waiting = client.waitForOrchestrationCompletion(id, true, 60, controller.signal);
controller.abort(); // Cancel this wait, not the orchestration.
await waiting; // Rejects with controller.signal.reason (an AbortError by default).
```

The timeout is in seconds (default: 60) and includes metadata generation and all retry delays.
Timeouts reject with `TimeoutError` and cancel the pending RPC. Completion waits recover from
server `DEADLINE_EXCEEDED` responses with backoff, without resetting that total timeout;
start waits and other errors are not retried by this wait logic. A later wait can still observe
the orchestration's result after a previous wait was cancelled or timed out.

### Worker concurrency

Core workers can send independent orchestration, activity, and entity concurrency hints to
the backend:

```typescript
const worker = new TaskHubGrpcWorker({
  concurrency: {
    maximumConcurrentOrchestrationWorkItems: 10,
    maximumConcurrentActivityWorkItems: 20,
    maximumConcurrentEntityWorkItems: 5,
  },
});
```

The worker does not locally throttle handlers, and the backend may have more than the requested
number of work items in flight or prefetched. Current Azure DTS versions treat `0` as no limit, so
do not use `0` to disable a work-item kind.

Omitted values default to 100 times `os.availableParallelism()`. Values must be non-negative
safe integers; `0` is forwarded unchanged. Values above the protocol's signed 32-bit range
are capped at `2147483647` on the wire. The same three hints are sent on initial and
reconnected work-item streams. These are per-stream hints, not a process-wide cap: a
replacement stream advertises the full hints even if a handler from the old stream is still running.

You can find more samples in the [examples/azure-managed](./examples/azure-managed) directory.

### Worker response delivery

An activity can return `42` but fail to report that result because of a transient gRPC error.
Workers retry the same completion response and token instead of running the activity again.
If a resend is accepted, the backend can advance the workflow using the saved result.
This also applies to orchestration and entity responses, including version-rejection responses.

The policy follows the .NET worker: up to ten SDK sends for `UNAVAILABLE`, `UNKNOWN`,
`DEADLINE_EXCEEDED`, or `INTERNAL`, with backoff starting at 200 ms, doubling to a 15-second
cap before adding 0-20% jitter. Permanent errors and exhausted attempts use the existing
error logs. Configured gRPC transport retries remain enabled, so ten SDK sends can involve
more than ten network attempts.

Workers built with the AzureManaged builder try to abandon the delivery if completion fails. If
abandonment also fails, health pings alone cannot release the delivery: the worker pauses
that stream and waits for already-dispatched handlers, including their settlement RPCs.
The first unconfirmed abandonment starts a single 30-second deadline. Heartbeat expiry
cannot interrupt this drain; if the heartbeat expires first, normal silent-disconnect
recovery applies. Explicit shutdown can interrupt either path. Deliveries still buffered
by Node are not dispatched during the drain. On disconnect, the Scheduler can redeliver
outstanding work. An accepted abandon leaves the stream open. A stale completion can return
`NOT_FOUND`, but a missing hub or masked authorization failure can return the same status.
The worker still attempts abandonment; `NOT_FOUND` on abandon does not confirm release.
The worker does not rerun work locally or cancel a
long-running activity during recovery; after the deadline, it can overlap a redelivery.
Other gRPC backends keep their existing behavior unless `reconnectOnUnconfirmedAbandonment`
is set to `true`. Opt in only if disconnect releases outstanding deliveries and stale
completion tokens are rejected.

The ten-send limit applies to one RPC retry sequence, **not** to the number of times DTS
can deliver the work. For example, an activity can perform a side effect and return a result
that is always too large to send. Even if abandonment succeeds every time, the backend
can redeliver the activity on the same stream and repeat that side effect. Reconnect backoff
does not limit these executions. Make side effects idempotent and investigate repeated
settlement errors; for a confirmed size limit, reduce or externalize the result rather
than assuming every `RESOURCE_EXHAUSTED` is a permanent payload error.

Workers can be upgraded independently; only upgraded workers recover their own streams.
See [rolling out AzureManaged worker recovery](packages/durabletask-js-azuremanaged/README.md#rolling-out-worker-stream-recovery)
for the package upgrade order and opt-out.

`stop()` cancels all response RPCs, including the initial send, and retry backoff using
the worker run's signal captured when the work item was dispatched. This applies equally
to inline and streamed orchestrations, activities, entities, and version-failure/rejection
responses. Work finishing after stop cannot send its first response, even after a restart.
User code and metadata generation are not canceled; if metadata finishes after stop,
the response RPC is not started. Channel retirement and backend lock durations are unchanged.
Retries do not guarantee connection recovery, acceptance of expired tokens, or exactly-once execution.

### Inspecting nested failures

Task errors expose an optional, read-only `innerFailure` chain, with `errorType`, `message`,
and optional `stackTrace` and `properties` at each level. For an activity failure
`OrderFailed -> PaymentFailed -> ConnectionTimeout`, orchestrator code can inspect:

```typescript
import { TaskFailedError } from "@microsoft/durabletask-js";

try {
  yield ctx.callActivity("placeOrder");
} catch (error) {
  if (error instanceof TaskFailedError) {
    const paymentFailure = error.details.innerFailure;
    const rootFailure = paymentFailure?.innerFailure;
    // If the backend supplied a structured "code" property, narrow its unknown value.
    const code = paymentFailure?.properties?.["code"];
    ctx.setCustomStatus({
      rootErrorType: rootFailure?.errorType,
      paymentCode: typeof code === "string" ? code : undefined,
    });
  }
  throw error;
}
```

The same chain is available as `context.lastFailure.innerFailure` in retry handlers and
`failure.innerFailure` in `RetryPolicy.handleFailure`. Inspecting nested failures does not
change retry decisions automatically. Client state and history also preserve the chain;
an uncaught or rethrown task error retains its `TaskFailedError` wrapper, with the original
task details under `state.failureDetails.innerFailure`.

Missing inner failures remain `undefined`; existing two- and three-argument
`FailureDetails` constructors still work, with an optional fourth argument for the inner
details and fifth argument for properties. Remote failures are not reconstructed as
JavaScript `Error.cause` objects.
The existing writer still limits ordinary `Error.cause` chains to ten inner levels;
reading or forwarding already-received failure details does not add a truncation limit.
If user code mutates received details into a cycle, forwarding preserves each unique
failure and ends the chain with `errorType: "CircularFailureDetails"` and
`message: "A circular innerFailure reference was detected."` rather than looping.

`properties` is a `Readonly<Record<string, unknown>>` containing values already received
from the backend: strings, numbers, booleans, `null`, arrays, and objects. Empty or absent
wire maps become `undefined`. Wire strings stay strings, including .NET `dt:`/`dto:`
date encodings; this is not CLR type reconstruction or a custom data converter.
The same properties reach retry callbacks, client state/history, entity failure details,
and test adapters. Ordinary JavaScript `Error` fields are **not** automatically collected.
Forwarding user-mutated properties rejects unsupported values (such as `Date`, `bigint`,
or `undefined`) and circular objects instead of silently dropping data. The current
protobuf dependency cannot retain the reserved `__proto__` map key on receipt; adding
that key before forwarding also raises a serialization error.

### Reusing orchestration instance IDs

Set the top-level `dedupeStatuses` start option when an instance ID may be reused. The list
contains the existing runtime statuses that must continue to produce an
`OrchestrationAlreadyExistsError`;
instances in every other supported runtime status are atomically replaced:

```typescript
import { OrchestrationStatus } from "@microsoft/durabletask-js";

await client.scheduleNewOrchestration(helloCities, undefined, {
  instanceId: "daily-greeting",
  dedupeStatuses: [OrchestrationStatus.RUNNING, OrchestrationStatus.PENDING],
});
```

For `TaskHubGrpcClient`, omitting `dedupeStatuses` preserves the backend's default duplicate-ID
behavior; passing `[]` makes every supported runtime status replaceable. The in-memory
`TestOrchestrationClient` mirrors the .NET shim, where omission also makes all statuses reusable.
`ValidDedupeStatuses` exports the seven supported statuses. The transient `CONTINUED_AS_NEW`
status is not replaceable. A list containing `TERMINATED` must also contain `RUNNING`, `PENDING`,
and `SUSPENDED`, because replacing a running instance first terminates it. The production client
forwards this validation to the backend and maps its `INVALID_ARGUMENT` response to `TypeError`;
the in-memory client validates it directly. The current shared protocol does not define a
no-op/`IGNORE` action: a matching dedupe status is an error, while a non-matching status is replaced.

## Supported patterns

The following orchestration patterns are supported.

### Function chaining

The getting-started example above demonstrates function chaining, where an orchestration calls a sequence of activities one after another. You can find the full sample at [examples/hello-world/activity-sequence.ts](./examples/hello-world/activity-sequence.ts).

### Fan-out/fan-in

An orchestration can fan-out a dynamic number of function calls in parallel and then fan-in the results:

```typescript
import { whenAll } from "@microsoft/durabletask-js";

const orchestrator: TOrchestrator = async function* (ctx: OrchestrationContext): any {
  const workItems = yield ctx.callActivity(getWorkItems);
  const tasks = [];
  for (const item of workItems) {
    tasks.push(ctx.callActivity(processWorkItem, item));
  }
  const results: number[] = yield whenAll(tasks);
  return results.reduce((sum, val) => sum + val, 0);
};
```

You can find the full sample at [examples/hello-world/fanout-fanin.ts](./examples/hello-world/fanout-fanin.ts).

Tasks can be shared between `whenAll` and `whenAny` groups without scheduling the activity again.
`whenAll` preserves every input position: `whenAll([task, task])` returns the task's result twice,
whether the task is pending or already complete.

### Human interaction and durable timers

An orchestration can wait for external events, such as a human approval, with optional timeout handling:

```typescript
import { whenAny } from "@microsoft/durabletask-js";

const purchaseOrderWorkflow: TOrchestrator = async function* (ctx: OrchestrationContext, order: Order): any {
  // Orders under $1000 are auto-approved
  if (order.cost < 1000) {
    return "Auto-approved";
  }

  // Orders of $1000 or more require manager approval
  yield ctx.callActivity(sendApprovalRequest, order);

  // Approvals must be received within 24 hours or they will be canceled
  const approvalEvent = ctx.waitForExternalEvent("approval_received");
  const timeoutEvent = ctx.createTimer(24 * 60 * 60);
  const winner = yield whenAny([approvalEvent, timeoutEvent]);

  if (winner === timeoutEvent) {
    approvalEvent.cancel?.();
    return "Cancelled";
  }

  timeoutEvent.cancel();
  yield ctx.callActivity(placeOrder, order);
  const approvalDetails = approvalEvent.getResult();
  return `Approved by ${approvalDetails.approver}`;
};
```

You can find the full sample at [examples/hello-world/human_interaction.ts](./examples/hello-world/human_interaction.ts).

`whenAny` doesn't cancel losing tasks. If a reminder timer wins, **reuse the same approval
wait or cancel it before sending the reminder**. Otherwise an approval that arrives while
`SendReminder` runs can complete the abandoned wait before the next one exists.

For a timeout, pass seconds or a `Date` to `waitForExternalEvent`, just like `createTimer`.
The SDK cancels the private durable timer when the event arrives. If the timer fires first,
the SDK cancels only that wait. An approval arriving during `SendReminder` is then buffered
for the next iteration unless another wait is active.

```typescript
import { TaskCancelledError, type TOrchestrator } from "@microsoft/durabletask-js";

const remindUntilApproved: TOrchestrator = async function* (ctx, orderId: string) {
  for (;;) {
    try {
      const approver: string = yield ctx.waitForExternalEvent("Approval", 24 * 60 * 60);
      return approver;
    } catch (error) {
      if (!(error instanceof TaskCancelledError)) throw error;
    }
    yield ctx.callActivity("SendReminder", orderId);
  }
};
```

Calling `approvalEvent.cancel()` stops that wait, not the orchestration or the sender. It
returns `true` only for a pending wait and cannot undo a delivery. A canceled wait is complete
but not failed. Yielding it or reading its result throws `TaskCancelledError`. `whenAll`
waits for every child, then propagates event cancellation unless a child failed, in which
case it aggregates the failures. Custom contexts that return plain tasks may not support
cancellation or timeouts; reuse one wait outside the loop in that case.

**Upgrade:** Each event goes to one wait. With multiple pending waits for the same
case-insensitive name, the **newest** now receives the next event, matching .NET. Older
waits stay active. Buffered messages are still consumed oldest first. Earlier workers
chose the oldest pending wait, so replaying affected histories can change which branch
runs and break replay. Don't mix worker versions: drain affected instances first or
isolate old and new workers by orchestration version or task hub.

### Versioned registration and dispatch

One worker can host multiple implementations of the same orchestrator or activity name:

```typescript
import { TaskHubGrpcClient, TaskHubGrpcWorker } from "@microsoft/durabletask-js";

const worker = new TaskHubGrpcWorker({
  versioning: { defaultVersion: "v2" },
  workItemFilters: "auto",
});
worker.addNamedOrchestrator("Order", async function* (ctx) {
  yield ctx.callActivity("Price");
}, "v1");
worker.addNamedOrchestrator("Order", async function* (ctx) {
  yield ctx.callActivity("Price");
  yield ctx.callSubOrchestrator("Audit");
}, "v2");
worker.addNamedActivity("Price", () => 100, "v1");
worker.addNamedActivity("Price", () => 120, "v2");
worker.addNamedOrchestrator("Audit", () => "audited", "v2");
await worker.start();

const client = new TaskHubGrpcClient();
await client.scheduleNewOrchestration("Order", undefined, { version: "v1" });
await client.scheduleNewOrchestration("Order", undefined, { version: "v2" });
```

`addOrchestrator(fn, version?)` and `addActivity(fn, version?)` retain the function's native name;
the named variants accept `(name, fn, version?)`. These signatures also apply to
`TestOrchestrationWorker` and `DurableTaskAzureManagedWorkerBuilder`. Entities remain name-only.

Versions are case-insensitive opaque strings: `"V1"` equals `"v1"`, but `"1"` and `"1.0"` are
different registrations. Omitted, `undefined`, `null` (JavaScript), and `""` versions identify the
unversioned registration. Whitespace-only registration versions are rejected; other strings are
not trimmed. Duplicate name/version pairs throw. **Task names remain case-sensitive in JavaScript**,
unlike .NET; this preserves existing JavaScript identifiers and function-name behavior.
Backend constraints still apply: Azure DTS accepts numeric `Major[.Minor[.Patch]]` orchestration
versions, so use values such as `"1.0.0"` and `"2.0.0"` rather than `"v1"` and `"v2"` with that service.

Dispatch uses the recorded `ExecutionStarted.version` during both initial execution and replay,
and `ActivityRequest.version` for activities. Exact matches win. Following the
[.NET factory contract](https://github.com/microsoft/durabletask-dotnet/blob/92474e9e35c66d64de36cabd0a17652376d37873/src/Worker/Core/DurableTaskFactory.cs),
a name with **only an unversioned registration** can handle any request version. Adding any
versioned registration for that name disables this fallback: unknown versions fail with the
existing not-registered error (including the requested version), marked non-retriable. An
unversioned request never selects a versioned implementation.

| Scheduled work | When `options.version` is omitted | Explicit `version: ""` |
| --- | --- | --- |
| Activity | Current orchestration instance's `ctx.version` | Unversioned |
| Sub-orchestration | Worker's `versioning.defaultVersion`, or unversioned if unset | Unversioned |
| Top-level orchestration | Client's `defaultVersion`, or unversioned if unset | Unversioned |

An explicit nonempty version overrides these defaults. Activities do **not** inherit the worker
default, and children do **not** inherit the parent's version. Both policy and handler retries
retain the originally selected version. Worker defaults do not change `continueAsNew` behavior.
The in-memory client accepts the start `version` option; its worker accepts
`{ versioning: { defaultVersion: "v2" } }`, but does not emulate gRPC worker acceptance/rejection.

**Acceptance policy is separate from implementation lookup.** `Strict` and `CurrentOrOlder`
apply before dispatch to both orchestrations and activities; registrations cannot bypass them.
`Strict` with no worker version accepts only unversioned work. An omitted `matchStrategy` means
`None`. `Reject` abandons mismatched work; `Fail` returns an explicit non-retriable failure.
Auto filters contain one entry per logical name: all registered versions (including `""` for
mixed registrations), or a wildcard for unversioned-only names. Under `Strict`, filters use the
configured worker version, including `""`. Explicit filters keep their configured versions.

Work item filtering is opt-in: omitted `workItemFilters` sends no filters, `"auto"` generates
them from registrations, and an explicit object selects only its configured entries.
`DurableTaskAzureManagedWorkerBuilder.useWorkItemFilters()` selects auto-generation;
passing an object selects explicit filters. Empty filter objects and lists remain valid.
Before connecting, `worker.start()` now rejects explicit filter names not registered in the
same task kind, listing all missing names grouped by orchestrations, activities, and entities.
Previously these configurations could start. Register each missing name on that worker or
remove it from the filters, then retry `start()`. Orchestrator and activity names are
case-sensitive (including aliases); entity names are case-insensitive. Validation checks
names across all registered versions, not filter versions or version-policy compatibility.
Valid configurations and their wire filters are unchanged.

**Migration:** previous JavaScript workers ignored activity request versions and always scheduled
unspecified activities as unversioned. Versioned parents now pass their version to activities;
use `{ version: "" }` to keep an activity unversioned. Setting a worker child default now affects
unspecified child calls; use explicit child versions for stable routing. Keep implementations for
all in-flight versions, and drain affected instances before changing replay-sensitive defaults or
mixing old and new workers. Adding the first versioned registration removes the name's legacy
catch-all, so register every version that still needs to run.

Azure Functions `app.orchestration` / `app.activity` remain host registrations with unique function
names, not a multi-version host-routing API. The embedded `DurableFunctionsWorker` inherits core
version dispatch and child defaults for integrations that supply versioned protobuf requests.

### Continue as new

Long-running orchestrations can restart with fresh history and optionally move to a new
orchestration version:

```typescript
const eternalOrchestrator: TOrchestrator = async function* (
  ctx: OrchestrationContext,
  iteration: number,
): any {
  yield ctx.callActivity(processIteration, iteration);
  ctx.continueAsNew(iteration + 1, true, "2.0.0");
};
```

With `true` as the second argument, the worker carries unconsumed external events into the next
execution in **arrival order across all event names**. Arrival order means the order in which
the worker receives events in history, not the time senders raised them. This includes events
delivered later in the same work item, even if the previous execution left a listener waiting
for them. Payload values are preserved. `waitForExternalEvent()` still matches names
case-insensitively and consumes the oldest buffered match. Consumed events never carry over; `false`
discards all unconsumed events.

**Upgrade:** Earlier workers grouped events by name, so `A1, B1, A2` could become `A1, A2, B1`.
With arrival order preserved, a new execution that consumes `A1` and then uses `whenAny` to wait
for `A` or `B` receives `B1` instead of `A2`. Upgrading changes future continue-as-new actions;
it does not reorder committed history or recover discarded events. If your workflow relies on
the old grouping, drain affected instances before upgrading and avoid mixing worker versions.

The optional third argument becomes the restarted orchestration's `ctx.version`; omit it to retain
the existing continue-as-new version behavior.

### Durable entities

Durable entities provide a way to manage small pieces of state with a simple object-oriented programming model:

```typescript
import { TaskEntity } from "@microsoft/durabletask-js";

interface CounterState {
  value: number;
}

class CounterEntity extends TaskEntity<CounterState> {
  add(amount: number): number {
    this.state.value += amount;
    return this.state.value;
  }

  get(): number {
    return this.state.value;
  }

  reset(): void {
    this.state.value = 0;
  }

  protected initializeState(): CounterState {
    return { value: 0 };
  }
}

// Register with the worker
worker.addNamedEntity("Counter", () => new CounterEntity());
```

You can find the full entity samples at [examples/entity-counter](./examples/entity-counter) and [examples/entity-orchestration](./examples/entity-orchestration).

## Obtaining the Protobuf definitions

Normal builds and tests use the checked-in gRPC bindings. To regenerate them from
`internal/protocol/protos/`, run these commands from the repository root:

```sh
npm ci --prefix tools --registry="$(npm config get registry)"
npm run generate-grpc
```

With `--prefix tools`, npm skips the root `.npmrc`. The `--registry` option
passes the root project's registry to the tools install.

To update `orchestrator_service.proto` from [durabletask-protobuf](https://github.com/microsoft/durabletask-protobuf),
run `npm run download-proto` before regenerating. See [code generation](./tools/README.md) for prerequisites.

## Contributing

Use Node.js 22.x or 24 and later for this workspace. Jest 30 excludes Node.js 23;
the published SDKs still support Node.js 22 and later.

This project welcomes contributions and suggestions. Most contributions require you to agree to a
Contributor License Agreement (CLA) declaring that you have the right to, and actually do, grant us
the rights to use your contribution. For details, visit https://cla.opensource.microsoft.com.

When you submit a pull request, a CLA bot will automatically determine whether you need to provide
a CLA and decorate the PR appropriately (e.g., status check, comment). Simply follow the instructions
provided by the bot. You will only need to do this once across all repos using our CLA.

This project has adopted the [Microsoft Open Source Code of Conduct](https://opensource.microsoft.com/codeofconduct/).
For more information see the [Code of Conduct FAQ](https://opensource.microsoft.com/codeofconduct/faq/) or
contact [opencode@microsoft.com](mailto:opencode@microsoft.com) with any additional questions or comments.

## Trademarks

This project may contain trademarks or logos for projects, products, or services. Authorized use of Microsoft
trademarks or logos is subject to and must follow
[Microsoft's Trademark & Brand Guidelines](https://www.microsoft.com/legal/intellectualproperty/trademarks/usage/general).
Use of Microsoft trademarks or logos in modified versions of this project must not cause confusion or imply Microsoft sponsorship.
Any use of third-party trademarks or logos are subject to those third-party's policies.
