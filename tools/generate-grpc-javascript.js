// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const source = path.resolve(__dirname, "../internal/protocol/protos");
const output = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(__dirname, "../packages/durabletask-js/src/proto");
const names = ["orchestrator_service", "large_payload_purge"];
const modules = path.join(__dirname, "node_modules");
const bin = path.join(modules, "grpc-tools", "bin");
const windows = process.platform === "win32";
const protoc = path.join(bin, windows ? "protoc.exe" : "protoc");
const grpcPlugin = path.join(bin, windows ? "grpc_node_plugin.exe" : "grpc_node_plugin");
const tsPlugin = path.join(modules, ".bin", windows ? "protoc-gen-ts.cmd" : "protoc-gen-ts");

for (const tool of [protoc, grpcPlugin, tsPlugin]) {
  if (!fs.existsSync(tool)) {
    console.error(`Missing ${tool}. Run this from the repository root with install scripts enabled:`);
    console.error('npm ci --prefix tools --registry="$(npm config get registry)"');
    process.exit(1);
  }
}

fs.mkdirSync(output, { recursive: true });
execFileSync(
  protoc,
  [
    `--proto_path=${source}`,
    `--plugin=protoc-gen-grpc=${grpcPlugin}`,
    `--plugin=protoc-gen-ts=${tsPlugin}`,
    `--js_out=import_style=commonjs,binary:${output}`,
    `--grpc_out=grpc_js:${output}`,
    `--ts_out=grpc_js:${output}`,
    ...names.map((name) => path.join(source, `${name}.proto`)),
  ],
  { stdio: "inherit" },
);

// The TypeScript plugin emits trailing spaces on class declarations.
for (const name of names) {
  const file = path.join(output, `${name}_pb.d.ts`);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/[ \t]+$/gm, ""));
}
