// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { ExportJobClientValidationError } from "../errors";

/**
 * Configuration for the export destination (Azure Blob Storage).
 */
export interface ExportDestination {
  /**
   * The name of the blob container.
   */
  readonly container: string;

  /**
   * An optional prefix (virtual directory path) for the blob names.
   * No slash-separated segment may equal `.` or `..`. Dots within names such as `v1.2` are allowed.
   */
  readonly prefix?: string;
}

export function validateExportPath(value: string | undefined, parameterName: "jobId" | "prefix" | "blobName"): void {
  if (value?.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new ExportJobClientValidationError(
      `${parameterName} must not contain '.' or '..' path segments.`,
      parameterName,
    );
  }
}
