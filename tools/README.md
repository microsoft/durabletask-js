# Protobuf Specification

We utilize the protobuf specification as described in [durabletask-protobuf](https://github.com/microsoft/durabletask-protobuf/)

## Generating

`grpc-tools` needs an installer that supports `tar` 8. The root npm override pins
the [Mapbox v3.0.0 release](https://github.com/mapbox/node-pre-gyp/releases/tag/v3.0.0)
by commit. Its source manifest still says `2.0.4-pre.0`; the npm package with
that version uses `tar` 7. Until `grpc-tools` supports a published `tar` 8
installer, `npm ci` needs access to `codeload.github.com` even with `--ignore-scripts`.

To generate the protobuf files, run:

```bash
# Usage: ./generate-grpc-javascript.sh "<DST_PATH>"
./tools/generate-grpc-javascript.sh ./src/proto
```
