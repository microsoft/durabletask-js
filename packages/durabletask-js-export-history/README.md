# Durable Task history export

`@microsoft/durabletask-js-export-history` exports terminal orchestration histories to Azure Blob Storage.

## Export modes and checkpoints

- **Batch** scans the configured completion-time range and finishes when the service returns a missing or empty
  continuation key.
- **Continuous** starts at `completedTimeFrom` and fixes the upper bound to the orchestrator's current UTC time.
  Each page uses the same bounds and status filter. An empty page with an advancing key still leads to the next page.

In either mode, an empty page that repeats the requested key ends the scan. If a page contains instances and
returns the same nonempty key, the job fails before exporting that page and retains its last checkpoint and counts.

A continuous job checkpoints the bounds and cursor together. After the last page, even one containing results, it
clears the cursor, saves the upper bound as the next start time, and waits one minute before listing again. Resetting
the cursor lets the next window find earlier-created instances that finished later.

The SDK uses the previous cutoff unchanged as the next lower bound. Azure Durable Task Scheduler currently matches
`completedTimeFrom <= completedTime < completedTimeTo`. For adjacent windows `[10:00, 11:00)` and `[11:00, 11:01)`,
a completion at `11:00` belongs to the second window. A provider that includes the upper bound can return it twice.
Progress counts export operations, not distinct instances.

Continuous export is best effort. The orchestrator's cutoff is not a service snapshot. For example, an instance
completed at `10:59:59` that becomes visible only after the `11:00` scan can be missed: the next window starts at
`11:00`. Clock skew can cause the same gap. Retain source histories and reconcile exports before purging them.

## Upgrading export workers

Drain older export workers before starting the new version. Runs without `useCompletionTimeWindows` replay their
original schedule until the next continue-as-new. New runs and continued generations set the flag. A continuous job
with only a legacy cursor then restarts from its configured `completedTimeFrom` once, which can repeat earlier exports.

Do not mix worker versions or roll back to older workers while marked histories can be dispatched to them. Older
workers ignore the flag and can schedule a timer where the new version calls `commitCheckpoint`, causing replay to
fail with `NonDeterminismError`.
