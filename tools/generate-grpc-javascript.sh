#!/usr/bin/env bash
# Copyright (c) Microsoft Corporation. All rights reserved.
# Licensed under the MIT License.

exec node "$(dirname "$0")/generate-grpc-javascript.js" "$@"