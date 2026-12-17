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
   * Fixed inclusive upper bound while paging a continuous export window.
   * Omitted once the window is complete.
   */
  readonly completedTimeTo?: Date;
}
