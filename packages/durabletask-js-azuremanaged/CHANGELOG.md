## Upcoming

### New

### Fixes

## v0.5.0 (2026-12-28)

### New

- Add `.useExternalizedPayloads()` to client and worker builders, preserving payload settings
  across connection-option replacement and enabling transparent payload storage and reserved
  auto-purge tasks in the core SDK. Require core `>=0.5.0` for payload and recovery support.
- Support the `ResourceId` token audience URI in connection strings and an optional final `resourceId`
  argument in the client/worker factory functions, alongside existing builder/options setters.
  Trim surrounding whitespace and trailing slashes, remove one case-insensitive `/.default` suffix,
  and reject nonempty values that normalize to empty. Preserve custom URI casing and normalize
  slash-heavy inputs in linear time.
- Support optional connection-string `AuthorityHost` for SDK-created Azure Identity credentials that
  support authority configuration. Omission preserves Azure Identity defaults/environment settings.
  Caller-supplied credentials own their authority; managed identity and developer-tool clouds remain separate.
- Add an optional final version argument to all orchestrator/activity builder registrations,
  preserving same-name versions and version-aware auto filters in the built worker.
- Add `DurableTaskAzureManagedWorkerBuilder.silentDisconnectTimeout()` to configure the
  core worker's work-item stream watchdog. Set it to `0` for sidecars that do not emit
  health-ping work items, including the current durabletask-go sidecar.
- Add `DurableTaskAzureManagedWorkerBuilder.channelRecreateFailureThreshold()` to control when
  consecutive likely-poisoned failures recreate the gRPC channel.
- Add `DurableTaskAzureManagedClientBuilder.channelRecreateFailureThreshold()` and
  `.minChannelRecreateIntervalMs()` to tune or disable the core client's channel recovery.

### Breaking changes

- Missing, null, or empty resource IDs now default to `https://durabletask.azure.us` when `REGION_NAME`
  starts with `usgov` or `usdod` (case-insensitive), otherwise `https://durabletask.io`. Defaults are
  captured per options instance and preserved across token refreshes and worker reconnects.
  Set `ResourceId=https://durabletask.io` (or `.resourceId("https://durabletask.io")`) explicitly to
  retain the public audience in a government-region environment. Audience selection does not change
  the service endpoint or credential authority/cloud.
- Schemeless endpoints now default to HTTPS. Connection-string and builder `.endpoint(...)` users
  must prefix plaintext local or emulator endpoints with `http://`.

### Fixes

- Enable stream recovery when the Scheduler cannot confirm work-item abandonment, so health
  pings do not keep an outstanding delivery locked to a worker that is no longer processing it.
  Use `builder.reconnectOnUnconfirmedAbandonment(false)` to retain legacy behavior during rollout.
- Explicitly disable core timer segmentation in the Azure-managed worker builder, matching Python's
  native DTS timers. Functions connected to DTS still inherits the core three-day default.
- Select TLS from the Azure-managed endpoint scheme independently of authentication, and require explicit opt-in
  before sending token credentials over an insecure endpoint.

### Changes

- Recover gRPC client channels after consecutive transport failures ([#411](https://github.com/microsoft/durabletask-js/pull/411))
- fix(deps): address Dependabot alerts in the SDK and Functions test app ([#406](https://github.com/microsoft/durabletask-js/pull/406))
- Reconnect the AzureManaged worker stream after unconfirmed abandonment ([#402](https://github.com/microsoft/durabletask-js/pull/402))
- feat: [6/6] document package and validate large payload usage ([#393](https://github.com/microsoft/durabletask-js/pull/393))
- feat: [5/6] add reserved payload cleanup worker tasks ([#392](https://github.com/microsoft/durabletask-js/pull/392))
- build(deps): bump @grpc/grpc-js ([#380](https://github.com/microsoft/durabletask-js/pull/380))
- feat: [2/6] integrate payloads with clients workers and history ([#389](https://github.com/microsoft/durabletask-js/pull/389))
- fix: validate explicit worker filters at startup ([#379](https://github.com/microsoft/durabletask-js/pull/379))
- Add configurable Azure Managed token audiences and credential authority ([#374](https://github.com/microsoft/durabletask-js/pull/374))
- feat: add versioned task registration and dispatch ([#368](https://github.com/microsoft/durabletask-js/pull/368))
- fix: align long durable timers and cancellation with Python ([#366](https://github.com/microsoft/durabletask-js/pull/366))
- fix(azuremanaged): select TLS from endpoint scheme ([#360](https://github.com/microsoft/durabletask-js/pull/360))
- fix: reconnect silent worker streams ([#357](https://github.com/microsoft/durabletask-js/pull/357))
- fix(release): give Azure Managed its own changelog ([#344](https://github.com/microsoft/durabletask-js/pull/344))

## v0.4.0 (2026-07-31)

### Changes

- fix: trim whitespace from tenant values in connection string parsing ([#311](https://github.com/microsoft/durabletask-js/pull/311))
- [copilot-finds] Bug: Fix off-by-one in createServiceConfig maxRetries→maxAttempts conversion ([#287](https://github.com/microsoft/durabletask-js/pull/287))
- [copilot-finds] Improve: Add addEntity/addNamedEntity methods to DurableTaskAzureManagedWorkerBuilder ([#266](https://github.com/microsoft/durabletask-js/pull/266))
- Fix race condition in AccessTokenCache concurrent token fetches ([#178](https://github.com/microsoft/durabletask-js/pull/178))
- build(deps): bump @grpc/grpc-js ([#259](https://github.com/microsoft/durabletask-js/pull/259))
- fix: preserve error cause in getHostAddress() for better debugging ([#194](https://github.com/microsoft/durabletask-js/pull/194))
- [copilot-finds] Bug: Connection string parser uses case-sensitive key lookup ([#196](https://github.com/microsoft/durabletask-js/pull/196))
- feat: Implement work item filters ([#168](https://github.com/microsoft/durabletask-js/pull/168))
