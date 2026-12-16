# Generating gRPC bindings

Normal builds and tests use checked-in bindings. To regenerate them, run these
commands from the repository root with Node.js 22.x or 24 and later:

```sh
npm ci --prefix tools --registry="$(npm config get registry)"
npm run generate-grpc
```

With `--prefix tools`, npm does not read the root `.npmrc`. Passing `--registry`
uses the root project's configured registry or npm's default if none is set.

The generator reads both definitions in [`internal/protocol/protos`](../internal/protocol/protos/)
and writes JavaScript and TypeScript declarations to `packages/durabletask-js/src/proto/`.
To compare output without modifying the checked-in files, use
`npm run generate-grpc -- <output-directory>`.

The `tools` package has its own lockfile outside the npm workspaces. Its install
needs lifecycle scripts enabled to download the native compiler and plugin from
`node-precompiled-binaries.grpc.io`. Only this install needs `codeload.github.com`:
the `grpc-tools` override pins
the [Mapbox v3.0.0 release](https://github.com/mapbox/node-pre-gyp/releases/tag/v3.0.0)
by commit for `tar` 8 support. Its source manifest still says `2.0.4-pre.0`;
the npm package with that version uses `tar` 7.
