## Upcoming

### New

### Fixes


## v0.5.0 (2026-12-28)

### New

- Add opt-in `payloads` storage to gRPC clients/workers, with transparent UTF-8-size-based
  externalization and awaited query/history/work-item hydration across orchestration, activity,
  and entity V1/V2 payloads. Add the optional `@microsoft/durabletask-js-azureblob` storage package.
- Add .NET-aligned `setLargePayloadAutoPurge()`, reserved replay-safe cleanup tasks, and DTS
  lifecycle transport. Storage configuration alone does not enable deletion; cleanup checks
  blob ownership and ETags, preserves uncertain outcomes, and leaves legacy v1 blobs untouched.
- Expose readonly `OrchestrationContext.sourceInstanceId` from the existing protobuf
  request properties on initial execution and replay, independently of parent identity.
  Strings are preserved verbatim; null or missing metadata returns `undefined`.
- Expose optional `PurgeResult.isComplete` from the backend for single-instance and filtered purges:
  `true` means finished, `false` means partial, and `undefined` means completion was not reported.
  Existing `deletedInstanceCount` values and count-only construction are unchanged.
- Add readonly `OrchestrationState.isRunning` and `isCompleted` predicates computed from
  `runtimeStatus`. Completion means `COMPLETED`, `FAILED`, or `TERMINATED` (not necessarily success),
  matching .NET; `CANCELED` is excluded.
- Expose readonly `OrchestrationContext.name` from execution-start history, preserving logical
  aliases and case on initial execution and replay. `RuntimeOrchestrationContext` constructor
  arguments are unchanged; manually constructed contexts have an empty name until initialized.
- Add an optional `reason` to client `suspendOrchestration()` and `resumeOrchestration()`,
  forwarded unchanged to the service and recorded in in-memory test history. Empty strings
  are preserved; omitted reasons remain absent.
- Expose readonly `ActivityContext.name` and `ActivityContext.version` from the activity request,
  preserving the requested version even when an unversioned implementation handles it. Existing
  two-argument context construction remains supported, with empty name/version defaults.
- Add optional version arguments to orchestrator/activity registrations in core and test workers,
  dispatch by recorded/request version, and preserve versions in the in-memory backend. Same-name
  versions coexist; unversioned-only registrations retain the .NET-compatible fallback.
- Align core and test worker timers with Python: three-day segments by default and
  `maximumTimerIntervalMs` override (`null`, zero, or negative disables segmentation).
  Positive fractions round up to milliseconds to match JavaScript Date precision.
- Add .NET-aligned worker history streaming: hydrate service-selected history before
  version checks and replay. History errors produce a Failed completion; shutdown
  cancels without submitting completion.
- Add an optional per-call `AbortSignal` to client start and completion waits.
- Add `ConcurrencyOptions` to configure the orchestration, activity, and entity concurrency
  hints sent by `TaskHubGrpcWorker` to the backend.
- Add an optional `newVersion` parameter to `OrchestrationContext.continueAsNew()` for version migrations.
- Implement entity support in the in-memory testing backend ([#341](https://github.com/microsoft/durabletask-js/pull/341))
- Add the top-level `StartOrchestrationOptions.dedupeStatuses` option, `ValidDedupeStatuses`, and
  `OrchestrationAlreadyExistsError`, aligned with the .NET status-based duplicate rejection and
  atomic replacement contract. The gRPC client defers omitted policies to its backend, while the
  in-memory test client mirrors the .NET shim by treating omission as all statuses reusable. The
  shared protocol does not support atomic no-op/`IGNORE`.
- Add the `CANCELED` member to the public `OrchestrationStatus` enum.

### Fixes

- SDK-owned gRPC clients, including Azure-managed clients, now replace their channel after five
  consecutive unary transport failures by default. Long-poll wait deadlines and local cancellations
  do not count. The triggering call still fails; later calls and retries use the fresh connection,
  and idle retired connections close immediately. Tune it with `channelRecreateFailureThreshold`
  (non-positive disables) and `minChannelRecreateIntervalMs`.
- Run synchronous `function*` orchestrators through the same task scheduling and replay path as
  `async function*` instead of completing with `{}` without executing their bodies.
- Add opt-in `reconnectOnUnconfirmedAbandonment` for gRPC workers: when abandonment cannot
  be confirmed, drain and reconnect only the affected work-item stream.
- Keep a client's and a worker's calls on the backend that served them: each client and worker now
  keeps one cookie jar for its lifetime, learns `Set-Cookie` from backend responses (including after
  a worker reconnects), and replays the cookie on later calls, as the .NET SDK does. Without it,
  load balancers that route by cookie (for example Azure App Service) can send
  `CompleteActivityTask` and similar calls to a different node. The jar keeps at most 20 cookies of
  4096 bytes each, and cookies are not logged. A cookie that a call sets itself is sent as given and
  the jar adds only its other cookies. No jar is added when `channelOverride`,
  `channelFactoryOverride` or `callInvocationTransformer` is set, because those calls may go to
  another host.
- Scope reserved payload-cleanup version exemptions and filters to their task kind, preserving
  customer tasks with reserved names in another category and their configured versions.
- Validate malformed v2 cleanup tokens before store I/O; use `InvalidPayloadTokenError` for
  provider-specific token failures, including path-style missing blob names. Retry uncertain
  store failures such as native fetch `TypeError` network errors, not every `TypeError` as malformed.
- Stop queued cleanup deletes on caller/worker cancellation, drain started deletes and preserve
  the original cancellation reason. The independent 60-second per-delete timeout remains retryable.
- Preserve cleanup activity metadata failures unchanged; only scheduler RPC failures trigger
  precondition idling or unsupported-backend handling.
- Cancel metadata acquisition waits before dispatch and preserve the original cancellation reason,
  including auto-purge setting and runner lifecycle calls. Cancellation detaches the SDK wait;
  third-party metadata generation may finish later, but cannot dispatch a canceled RPC.
- Determine single-instance purge routing from ordinary/entity IDs regardless of payload storage,
  matching .NET management clients without changing purge timeout/completion semantics.
- Keep `PayloadStorageException` cause options structural so its public declarations remain
  usable by ES2020 consumers without the global ES2022 `ErrorOptions` type.
- Deduplicate auto-purge runner startup only after an actual scheduler RPC duplicate response.
  Preserve upload/metadata error identity, including matching semantic error types, and cancellation.
- Share the unary client payload/metadata/RPC/hydration pipeline across scheduling, waits, rewind,
  and restart. Only actual RPC failures enter operation-specific error translation or retry;
  storage and metadata failures keep their original identity, and cancellation prevents retries.
- Restrict scheduling error translation to `startInstance` RPC failures. Payload upload and
  metadata errors retain their original identity instead of becoming duplicate-ID or argument errors.
- Limit completion-wait deadline retries to scheduler RPC failures. Payload download errors,
  including custom-store gRPC deadlines, propagate unchanged after the successful wait response.
- Abandon acquired worker work items when enabled payload hydration or unconverted output storage
  processing fails, awaiting shutdown-aware bounded release retries without creating fake business
  failures. Tokenless host processing preserves unconverted storage errors.
- Complete entity V1/V2 batches instead of abandoning them on permanent output storage or size-limit
  failures. Restore the original state or payload reference, discard outgoing actions, and replace
  successes with non-retriable operation failures while preserving existing failures and correlation.
- Apply payload externalization and UTF-8 size limits to native continue-as-new carryover history.
  Event metadata, ordering, and hydrated payload values are preserved.
- Validate every eligible payload's UTF-8 size before starting uploads, preventing storage writes
  and token mutations for deterministically oversized messages. Precancellation, worker failure
  conversion, and bounded I/O error handling are preserved; transient I/O or submission failures
  can still leave stored payloads.
- Skip store-recognized payload tokens before externalization size checks and uploads, so retries
  of already or partially externalized messages hydrate back to the original data in one pass.
- Preserve canceled payload processing as an error instead of a permanent worker failure, even
  when the abort reason resembles a storage failure. Rethrow the drained runner's original error
  without replacing earlier I/O failures with a later cancellation reason.
- Include rewind-history input in payload hydration, externalization, and UTF-8 size preflight,
  preserving the rewind reason and metadata.
- Prevent shared or duplicate pending tasks from stranding `whenAll` orchestrations after all
  activities finish. Notify every dependent composite, preserve duplicate result positions,
  and detach completed `whenAny` groups from their remaining children.
- Preserve trailing external events in the same work item after `continueAsNew(..., true)`,
  rather than delivering them to abandoned listeners in the previous execution. Already-consumed
  events are not duplicated; `saveEvents=false` still discards unprocessed events. Case-insensitive
  event-name matching, per-name FIFO ordering, and payload values are unchanged.
- Preserve arrival order across names for unconsumed external events in `continueAsNew(..., true)`.
  Earlier workers grouped events by name, which could change the winner of `whenAny` in the
  next execution. Already committed history is unchanged.
- Handle external event names such as `constructor` and `__proto__` without failing the
  orchestration. Case-insensitive matching, per-name FIFO ordering, and unprocessed-event
  carryover through continue-as-new are preserved.
- Make the Durable Task activity execution span active while user activity code runs, so
  spans created by activities inherit the correct parent across awaits and concurrent executions.
- Preserve received structured failure `properties` in task errors, retry callbacks, client
  state/history, entity failures, and testing. Forward them with rethrown task failure chains.
  Empty wire maps remain `undefined`; arbitrary JavaScript `Error` fields are not collected.
- Preserve nested `innerFailure` details in task errors, retry handlers and predicates,
  client state/history, and in-memory testing. Uncaught or rethrown task failures retain
  their received chain beneath the existing `TaskFailedError` wrapper. Retry decisions
  and the ordinary `Error.cause` serialization depth limit are unchanged.
  User-mutated circular detail chains terminate with an explicit `CircularFailureDetails`
  marker after the unique prefix, without imposing a depth limit on finite received chains.
- Preserve explicit empty activity and child versions on the protobuf wire, including the
  unversioned child default, so concrete empty-version work-item filters can match them.
- Reject uninitialized `whenAll` results after a canceled child's completion callback throws,
  rather than allowing a caught cancellation followed by `yield` to report success.
- Prevent late timers from scheduling activity or sub-orchestration retries or additional
  timer segments after an orchestration completes, is terminated, or calls `continueAsNew()`.
- Align worker response cancellation with .NET: `stop()` cancels initial sends as well
  as retries and backoff for all work items. Work finishing after stop no longer sends a response.
- Retry worker completion and version-rejection responses on transient gRPC failures, reusing
  the computed response without rerunning user code. Bound SDK sends to ten with shutdown-aware backoff.
- Cancel pending client wait RPCs on timeout or cancellation without terminating the orchestration.
  Retry server `DEADLINE_EXCEEDED` responses for completion waits with backoff within the original total timeout.
- Bound each worker sidecar hello attempt to 30 seconds, retry failed connections, and cancel
  pending hello calls and reconnect delays when the worker stops.
- Align worker stream recovery with the .NET SDK: reconnect after 120 seconds without a message
  or health ping, reset retry state only after the first message, use full-jitter backoff, reuse
  channels until five likely-poisoned failures, isolate recreated grpc-js transports, and defer
  disposal of replaced channels. Sidecars that do not send health-ping work items, including the
  current durabletask-go sidecar, should set `silentDisconnectTimeoutMs` to `0`.

### Breaking changes

- Workers now reject explicit work-item filter names not registered in the corresponding
  task kind at `start()`, before connecting. Previously these configurations could start.
  One error lists all missing names; register them or remove them from the filters before
  retrying. Valid configurations, empty/auto/default filters, and filter versions are unchanged.
  Orchestrator/activity names remain case-sensitive; entity names remain case-insensitive.
- Custom `OrchestrationContext` subclasses and typed test doubles must implement the new
  `name` getter/property. Orchestrators consuming SDK-provided contexts require no changes.
- Activity calls without an explicit version now inherit the parent's instance version, and
  child calls inherit the worker's `versioning.defaultVersion`; explicit `""` selects unversioned.
  Worker acceptance checks now also apply to activities; `Strict` with an empty worker version
  filters for unversioned work. Adding a versioned registration disables that name's unversioned
  catch-all. Missing registrations are non-retriable. See README migration guidance before
  changing defaults or upgrading workers with in-flight versioned instances.
- Core timers now default to three-day segments instead of native timers; Azure-managed workers
  explicitly retain native timers.
- `TimerTask.cancel()` now returns a boolean, marks the timer canceled and complete, and notifies
  composite parents. Timer `result` aliases `getResult()` and throws while pending, failed, or
  canceled (`TaskCancelledError`). This matches Python's timer cancellation contract, including
  propagation from whenAll's final child callback. Drain affected instances before changing
  interval settings, mixing versions, or rolling back.

### Changes

- Recover gRPC client channels after consecutive transport failures ([#411](https://github.com/microsoft/durabletask-js/pull/411))
- fix(core): stop late timers from scheduling work after completion ([#407](https://github.com/microsoft/durabletask-js/pull/407))
- fix(worker): fail entity operations on permanent output payload errors ([#410](https://github.com/microsoft/durabletask-js/pull/410))
- fix(core): preserve external event order across continue-as-new ([#409](https://github.com/microsoft/durabletask-js/pull/409))
- fix(core): Run synchronous generator orchestrators instead of completing with `{}` ([#408](https://github.com/microsoft/durabletask-js/pull/408))
- fix(deps): address Dependabot alerts in the SDK and Functions test app ([#406](https://github.com/microsoft/durabletask-js/pull/406))
- Reconnect the AzureManaged worker stream after unconfirmed abandonment ([#402](https://github.com/microsoft/durabletask-js/pull/402))
- Replay backend affinity cookies from clients and workers ([#404](https://github.com/microsoft/durabletask-js/pull/404))
- feat: [5/6] add reserved payload cleanup worker tasks ([#392](https://github.com/microsoft/durabletask-js/pull/392))
- feat: [4/6] add payload purge protocol and client lifecycle ([#391](https://github.com/microsoft/durabletask-js/pull/391))
- build(deps): bump @grpc/grpc-js ([#380](https://github.com/microsoft/durabletask-js/pull/380))
- feat: [2/6] integrate payloads with clients workers and history ([#389](https://github.com/microsoft/durabletask-js/pull/389))
- feat: add core payload contracts and bounded processing ([#388](https://github.com/microsoft/durabletask-js/pull/388))
- Expose orchestration clone source instance ID ([#385](https://github.com/microsoft/durabletask-js/pull/385))
- fix: complete shared and duplicate whenAll tasks ([#383](https://github.com/microsoft/durabletask-js/pull/383))
- fix: preserve trailing events after continue-as-new ([#386](https://github.com/microsoft/durabletask-js/pull/386))
- fix: handle prototype-colliding external event names ([#384](https://github.com/microsoft/durabletask-js/pull/384))
- fix: activate activity trace context ([#381](https://github.com/microsoft/durabletask-js/pull/381))
- fix: validate explicit worker filters at startup ([#379](https://github.com/microsoft/durabletask-js/pull/379))
- feat: expose purge completion status ([#378](https://github.com/microsoft/durabletask-js/pull/378))
- feat: add orchestration state status predicates ([#376](https://github.com/microsoft/durabletask-js/pull/376))
- fix: preserve received failure properties ([#375](https://github.com/microsoft/durabletask-js/pull/375))
- feat: expose orchestration context name ([#373](https://github.com/microsoft/durabletask-js/pull/373))
- feat: forward optional suspend and resume reasons ([#372](https://github.com/microsoft/durabletask-js/pull/372))
- fix: preserve nested task failure details ([#371](https://github.com/microsoft/durabletask-js/pull/371))
- feat: expose activity request name and version in context ([#370](https://github.com/microsoft/durabletask-js/pull/370))
- feat: add versioned task registration and dispatch ([#368](https://github.com/microsoft/durabletask-js/pull/368))
- fix: align long durable timers and cancellation with Python ([#366](https://github.com/microsoft/durabletask-js/pull/366))
- feat(worker): align history streaming with .NET ([#363](https://github.com/microsoft/durabletask-js/pull/363))
- fix: retry worker response delivery on transient gRPC failures ([#365](https://github.com/microsoft/durabletask-js/pull/365))
- fix(client): cancel waits and recover completion deadlines ([#362](https://github.com/microsoft/durabletask-js/pull/362))
- feat: configure core worker concurrency hints ([#359](https://github.com/microsoft/durabletask-js/pull/359))
- fix: reconnect silent worker streams ([#357](https://github.com/microsoft/durabletask-js/pull/357))
- fix: bound worker hello and cancel reconnect backoff ([#353](https://github.com/microsoft/durabletask-js/pull/353))
- feat: support versioned continue-as-new ([#351](https://github.com/microsoft/durabletask-js/pull/351))
- Support status-based orchestration ID reuse policy ([#352](https://github.com/microsoft/durabletask-js/pull/352))
- feat(testing): implement entity support in the in-memory backend ([#341](https://github.com/microsoft/durabletask-js/pull/341))
- fix: cancel pending timers on continue-as-new in InMemoryOrchestrationBackend ([#328](https://github.com/microsoft/durabletask-js/pull/328))
- fix: propagate exceptions from immediately-failed tasks in resume() loop ([#329](https://github.com/microsoft/durabletask-js/pull/329))
- [copilot-finds] Bug: Add missing input validation to signalEntity() and getEntity() client methods ([#325](https://github.com/microsoft/durabletask-js/pull/325))
- refactor: remove dead _failedTasks field and unused async-pageable.ts ([#284](https://github.com/microsoft/durabletask-js/pull/284))
- fix: waitForState timeout handler fails to remove stale waiter ([#330](https://github.com/microsoft/durabletask-js/pull/330))

## v0.4.0 (2026-07-31)

### Changes

- feat(durable-functions): restore worker-side callHttp ([#333](https://github.com/microsoft/durabletask-js/pull/333), fixes [#318](https://github.com/microsoft/durabletask-js/issues/318))
- [copilot-finds] Bug: Entity getState() produces unhelpful SyntaxError for corrupted state ([#309](https://github.com/microsoft/durabletask-js/pull/309))
- fix: prevent infinite loop in suspend/resume event buffer iteration ([#306](https://github.com/microsoft/durabletask-js/pull/306))
- fix: clear stale in-memory purge queue entries ([#285](https://github.com/microsoft/durabletask-js/pull/285))
- fix: preserve error cause chains in failure details ([#310](https://github.com/microsoft/durabletask-js/pull/310))
- fix: treat empty entity operation input as no input ([#283](https://github.com/microsoft/durabletask-js/pull/283))
- fix: use getValue() instead of toString() on protobuf StringValue in activity execution ([#280](https://github.com/microsoft/durabletask-js/pull/280))
- fix: clean up orchestration history streams ([#314](https://github.com/microsoft/durabletask-js/pull/314))
- fix: make raiseIfFailed honor failed runtime status ([#308](https://github.com/microsoft/durabletask-js/pull/308))
- fix: prevent test worker crash during completion error handling ([#305](https://github.com/microsoft/durabletask-js/pull/305))
- Add `durable-functions@4.0.0` — Azure Functions Durable provider on the gRPC core (+ core host helpers, E2E CI, and release pipeline) ([#282](https://github.com/microsoft/durabletask-js/pull/282))
- fix: use failure details for failed orchestration span messages ([#290](https://github.com/microsoft/durabletask-js/pull/290))
- Fix #301: WhenAll wait-all + aggregate-exception semantics (root cause of rewind deadlock) ([#302](https://github.com/microsoft/durabletask-js/pull/302))
- Add rewind support ([#296](https://github.com/microsoft/durabletask-js/pull/296))
- Fix #292: align core Task/TimerTask public shape (result/isCompleted/isFaulted, cancellable TimerTask) ([#293](https://github.com/microsoft/durabletask-js/pull/293))
- test: add missing RetryableTask coverage for non-retriable, remaining-timeout, and complete() override ([#289](https://github.com/microsoft/durabletask-js/pull/289))
- Fix #291: accept EVENTSENT/EVENTRAISED confirmation for entity calls on classic (Azure Storage) backend ([#294](https://github.com/microsoft/durabletask-js/pull/294))
- fix: normalize entity query prefix in client.getEntities() ([#286](https://github.com/microsoft/durabletask-js/pull/286))
- fix: validate invalid createTimer inputs ([#288](https://github.com/microsoft/durabletask-js/pull/288))
- fix: preserve EntityOperationFailedException details ([#277](https://github.com/microsoft/durabletask-js/pull/277))
- fix: exclude initializeState from TaskEntity method dispatch ([#278](https://github.com/microsoft/durabletask-js/pull/278))
- fix: preserve V2 entity operation info for index zero ([#279](https://github.com/microsoft/durabletask-js/pull/279))
- Add input validation for empty event names in waitForExternalEvent() and sendEvent() ([#276](https://github.com/microsoft/durabletask-js/pull/276))
- fix: reject non-finite retry policy values ([#274](https://github.com/microsoft/durabletask-js/pull/274))
- fix: use ordinal string comparison for deterministic ordering ([#273](https://github.com/microsoft/durabletask-js/pull/273))
- test: add Task and CompletableTask coverage ([#272](https://github.com/microsoft/durabletask-js/pull/272))
- fix: add missing action types to non-determinism method names ([#271](https://github.com/microsoft/durabletask-js/pull/271))
- fix: preserve continue-as-new carryover event ordering ([#269](https://github.com/microsoft/durabletask-js/pull/269))
- Fix: Handle EntityUnlockSent events in orchestration executor replay ([#268](https://github.com/microsoft/durabletask-js/pull/268))
- fix: Update instance status on suspend/resume in InMemoryOrchestrationBackend ([#176](https://github.com/microsoft/durabletask-js/pull/176))
- fix: prevent duplicate completion actions when setFailed() is called after setComplete() ([#267](https://github.com/microsoft/durabletask-js/pull/267))
- fix: use epoch fallback for entity lastModifiedTime ([#265](https://github.com/microsoft/durabletask-js/pull/265))
- fix: handle EventSent replay events ([#264](https://github.com/microsoft/durabletask-js/pull/264))
- fix: propagate parent instance info in in-memory backend ([#263](https://github.com/microsoft/durabletask-js/pull/263))
- fix: avoid wildcard names for anonymous generator functions ([#262](https://github.com/microsoft/durabletask-js/pull/262))
- fix: use epoch fallback for missing orchestration timestamps ([#261](https://github.com/microsoft/durabletask-js/pull/261))
- fix: add UNKNOWN fallback in getNewEventSummary for unrecognized event types ([#260](https://github.com/microsoft/durabletask-js/pull/260))
- [copilot-finds] Improve: withTimeout() input validation and remove dead sleepWithAbort ([#258](https://github.com/microsoft/durabletask-js/pull/258))
- fix: prevent unhandled rejections in worker execution wrappers ([#257](https://github.com/microsoft/durabletask-js/pull/257))
- build(deps): bump @grpc/grpc-js ([#259](https://github.com/microsoft/durabletask-js/pull/259))
- fix: use toLowerCase() instead of toLocaleLowerCase() for event name matching ([#180](https://github.com/microsoft/durabletask-js/pull/180))
- fix: track entity execution in pendingWorkItems for graceful shutdown ([#179](https://github.com/microsoft/durabletask-js/pull/179))
- fix: move activity input JSON.parse inside try-catch for proper error handling ([#181](https://github.com/microsoft/durabletask-js/pull/181))
- fix: Validate first yielded value in orchestrator run() method ([#164](https://github.com/microsoft/durabletask-js/pull/164))
- fix: Sub-orchestration watcher uses unintended 30s default timeout in InMemoryOrchestrationBackend ([#156](https://github.com/microsoft/durabletask-js/pull/156))
- fix: serialize custom status eagerly to prevent executor crash ([#195](https://github.com/microsoft/durabletask-js/pull/195))
- fix: cancel pending timers when purging orchestration instances ([#197](https://github.com/microsoft/durabletask-js/pull/197))
- [copilot-finds] Bug: Fix TestOrchestrationClient null serialization divergence from real client ([#199](https://github.com/microsoft/durabletask-js/pull/199))
- [copilot-finds] Bug: newOrchestrationState drops failure details when error message or type is empty string ([#198](https://github.com/microsoft/durabletask-js/pull/198))
- fix: Preserve original gRPC error cause in rewindInstance and restartOrchestration ([#200](https://github.com/microsoft/durabletask-js/pull/200))
- fix: Catch exceptions from user-provided retry handlers to prevent orchestration crash ([#193](https://github.com/microsoft/durabletask-js/pull/193))
- feat: Implement work item filters ([#168](https://github.com/microsoft/durabletask-js/pull/168))
- fix: Add guard clause to handleSubOrchestrationCompleted to prevent unconditional resume ([#183](https://github.com/microsoft/durabletask-js/pull/183))
- fix: Add stream cleanup and retry logic to gRPC error handler ([#182](https://github.com/microsoft/durabletask-js/pull/182))
- fix: Use strict undefined check for taskId in completion event handlers ([#157](https://github.com/microsoft/durabletask-js/pull/157))
- Add comprehensive unit tests for WhenAnyTask ([#162](https://github.com/microsoft/durabletask-js/pull/162))
- fix: Add missing non-Task validation in generator failure recovery path ([#163](https://github.com/microsoft/durabletask-js/pull/163))
- fix: Entity StateShim.setState() corrupts cache on serialization failure ([#151](https://github.com/microsoft/durabletask-js/pull/151))
- fix: clear customStatus on continue-as-new in InMemoryOrchestrationBackend ([#155](https://github.com/microsoft/durabletask-js/pull/155))
- fix: propagate parent notification from composite tasks (WhenAllTask/WhenAnyTask) ([#150](https://github.com/microsoft/durabletask-js/pull/150))
- fix: use deterministic time in createTimer instead of Date.now() ([#146](https://github.com/microsoft/durabletask-js/pull/146))
- Fix WhenAllTask constructor resetting \_completedTasks counter ([#143](https://github.com/microsoft/durabletask-js/pull/143))
- Fix retry handler treating undefined/null/NaN/Infinity as retry signal ([#142](https://github.com/microsoft/durabletask-js/pull/142))
- Release v0.3.0 ([#147](https://github.com/microsoft/durabletask-js/pull/147))

## v0.3.0 (2026-03-06)

### Changes

- Fix falsy values (0, empty string, false, null) silently dropped during serialization ([#138](https://github.com/microsoft/durabletask-js/pull/138))
- Fix PR verification agent: grant contents:write to push verification branches ([#141](https://github.com/microsoft/durabletask-js/pull/141))
- Enforce Azure Managed e2e tests in daily-code-review agent ([#139](https://github.com/microsoft/durabletask-js/pull/139))
- Add sample code branch push step to PR verification agent ([#137](https://github.com/microsoft/durabletask-js/pull/137))
- Fix continueAsNew dropping fire-and-forget actions (sendEvent, signalEntity) ([#136](https://github.com/microsoft/durabletask-js/pull/136))
- fix: clear orchestrationQueueSet in InMemoryOrchestrationBackend.reset() ([#133](https://github.com/microsoft/durabletask-js/pull/133))
- PR Verification Agent + github action ([#132](https://github.com/microsoft/durabletask-js/pull/132))
- fix: update daily code review agent to require tracking issues before PRs ([#130](https://github.com/microsoft/durabletask-js/pull/130))
- Fix WhenAllTask crash when children complete after fail-fast ([#123](https://github.com/microsoft/durabletask-js/pull/123))
- Optimize daily code review agent with focused detection playbook ([#128](https://github.com/microsoft/durabletask-js/pull/128))
- feat: align tracing attributes with .NET SDK conventions ([#126](https://github.com/microsoft/durabletask-js/pull/126))
- fix: set instanceId on ActivityResponse in failure path ([#122](https://github.com/microsoft/durabletask-js/pull/122))
- Update code review agent instructions ([#119](https://github.com/microsoft/durabletask-js/pull/119))
- [copilot-finds] Bug: Fix whenAll([]) hanging orchestration forever ([#118](https://github.com/microsoft/durabletask-js/pull/118))
- Daily Code Review Agent ([#117](https://github.com/microsoft/durabletask-js/pull/117))
- refactor: streamline orchestration event handling and improve state management ([#115](https://github.com/microsoft/durabletask-js/pull/115))
- Bump tar in the npm_and_yarn group across 1 directory ([#113](https://github.com/microsoft/durabletask-js/pull/113))
- Release v0.2.0 ([#112](https://github.com/microsoft/durabletask-js/pull/112))

## v0.2.0 (2026-02-18)

### Changes

- Update README.md to clarify SDK compatibility and improve usage instructions ([#110](https://github.com/microsoft/durabletask-js/pull/110))
- Update ESRP release configuration for durabletask-js and durabletask-js-azuremanaged ([#109](https://github.com/microsoft/durabletask-js/pull/109))
- Add autonomous issue triage agent for GitHub issues management ([#108](https://github.com/microsoft/durabletask-js/pull/108))
- Release v0.1.0-beta.1 ([#107](https://github.com/microsoft/durabletask-js/pull/107))

## v0.1.0-beta.1 (2026-02-10)

### Changes

- Refactor get latest release tag step to exclude current version and improve changelog generation ([#105](https://github.com/microsoft/durabletask-js/pull/105))
- Update release workflow documentation and remove automated PR creation step ([#104](https://github.com/microsoft/durabletask-js/pull/104))
- Add release pipeline/doc + fix build pipeline ([#103](https://github.com/microsoft/durabletask-js/pull/103))
- Refactor release preparation workflow and add automated changelog update script ([#102](https://github.com/microsoft/durabletask-js/pull/102))
- Release Process Update ([#101](https://github.com/microsoft/durabletask-js/pull/101))
- Add samples and sample validation ci ([#100](https://github.com/microsoft/durabletask-js/pull/100))
- Fix misleading tracer cache invalidation comment and simplify logic ([#97](https://github.com/microsoft/durabletask-js/pull/97))
- Durable Entities Support ([#75](https://github.com/microsoft/durabletask-js/pull/75))
- Retry Handler Support when call activity or suborchestration ([#96](https://github.com/microsoft/durabletask-js/pull/96))
- Add OpenTelemetry distributed tracing example for Azure Managed DTS ([#95](https://github.com/microsoft/durabletask-js/pull/95))
- Versioning, recursive terminating/purging, Replay safe logger ([#93](https://github.com/microsoft/durabletask-js/pull/93))
- Implement in-memory orchestration backend for testing ([#94](https://github.com/microsoft/durabletask-js/pull/94))
- Parent Orchestration Access For SubOrchestration ([#92](https://github.com/microsoft/durabletask-js/pull/92))
- Add tags support for activities, sub-orchestrations, and client APIs ([#89](https://github.com/microsoft/durabletask-js/pull/89))
- Get Orchestration History ([#88](https://github.com/microsoft/durabletask-js/pull/88))
- Add Logger interface, AzureLoggerAdapter, and fix gRPC client stop ([#85](https://github.com/microsoft/durabletask-js/pull/85))
- NewGuid, SetCustomStatus, sendevent between orchestrations api support ([#86](https://github.com/microsoft/durabletask-js/pull/86))
- Rewind client api ([#84](https://github.com/microsoft/durabletask-js/pull/84))
- Update dependencies, ESLint configuration, and add pull request template ([#81](https://github.com/microsoft/durabletask-js/pull/81))
- Support retry handling when calling activity/suborchestrations ([#77](https://github.com/microsoft/durabletask-js/pull/77))
- Restart Instance ([#80](https://github.com/microsoft/durabletask-js/pull/80))
- Client api support - Getinstances/listinstanceids ([#78](https://github.com/microsoft/durabletask-js/pull/78))
- Add pre-commit hook to run lint on staged files ([#79](https://github.com/microsoft/durabletask-js/pull/79))
- Set up E2E testing infrastructure aligned with durabletask-python ([#74](https://github.com/microsoft/durabletask-js/pull/74))
- Add Azure-managed Durable Task support as separate npm package ([#73](https://github.com/microsoft/durabletask-js/pull/73))
- Remove submodule, add proto file download script ([#72](https://github.com/microsoft/durabletask-js/pull/72))
- Set low priority for scheduled runs ([#70](https://github.com/microsoft/durabletask-js/pull/70))
- retry workflows grpc stream ([#66](https://github.com/microsoft/durabletask-js/pull/66))

## v0.1.0-alpha.2

### New

- TLS connections support ([#40](https://github.com/microsoft/durabletask-js/pull/40))

### Fixes

- Fix a test case with a undefined result ([#42](https://github.com/microsoft/durabletask-js/pull/42))
- Check async generator ([#41](https://github.com/microsoft/durabletask-js/pull/41))

## v0.1.0-alpha.1

### New

- First release that support all basic orchestration patterns.
- Add CHANGELOG.md file to track changes across versions
