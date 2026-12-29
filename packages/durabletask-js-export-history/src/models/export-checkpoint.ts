// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

/**
 * Checkpoint representing the export progress cursor.
 */
export interface ExportCheckpoint {
  /**
   * The continuation key within the current scan. A missing or empty key ends pagination.
   */
  readonly lastInstanceKey?: string;

  /**
   * Inclusive lower completion-time bound for the current or next continuous export window.
   */
  readonly completedTimeFrom?: Date;

  /**
   * Fixed cutoff while paging a continuous export window. Once the window is
   * complete, this value becomes the next completedTimeFrom without adjustment.
   */
  readonly completedTimeTo?: Date;
}
