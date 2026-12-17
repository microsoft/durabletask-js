# Durable Task history export

`@microsoft/durabletask-js-export-history` exports terminal orchestration histories to Azure Blob Storage.

## Export modes and checkpoints

- **Batch** scans the configured completion-time range and finishes when the service returns a missing or empty
  continuation key.
- **Continuous** starts at `completedTimeFrom` and fixes the upper bound to the orchestrator's current UTC time.
  Each page uses the same bounds and status filter. An empty page with an advancing key still leads to the next page.

A continuous job checkpoints the bounds and cursor together. After the last page, even one containing results, it
clears the cursor, saves the upper bound as the next start time, and waits one minute before listing again. Resetting
the cursor lets the next window find earlier-created instances that finished later.

Both bounds are inclusive. For example, adjacent windows `[10:00, 11:00]` and `[11:00, 11:01]` can both export an
instance completed at `11:00`. Progress counts export operations, not distinct instances. The upper bound is not a
service snapshot: delayed visibility or clock skew can still cause missed completions. Reconcile exports before
purging source histories.

Existing runs keep their previous scheduling behavior until the next continue-as-new. A continuous job with only a
legacy cursor then restarts from its configured `completedTimeFrom` once, which can repeat earlier exports.
