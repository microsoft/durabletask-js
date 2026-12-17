// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { OrchestrationContext } from "../task/context/orchestration-context";
import { Task } from "../task/task";
import { TOutput } from "./output.type";

export type TOrchestratorGenerator =
  | Generator<Task<unknown>, unknown, unknown>
  | AsyncGenerator<Task<unknown>, unknown, unknown>;

export type TOrchestrator = (context: OrchestrationContext, input: any) => TOrchestratorGenerator | TOutput;
