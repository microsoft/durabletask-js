# Durable Task Protobuf Files

The build uses checked-in gRPC bindings. It does not download protocol definitions
or run the generators. See [code generation](../../../tools/README.md) to regenerate
the bindings from the definitions in this directory.

## Directory Structure

- `orchestrator_service.proto` - The main service contract from [durabletask-protobuf](https://github.com/microsoft/durabletask-protobuf)
- `large_payload_purge.proto` - The large payload purge contract
- `../SOURCE_COMMIT` - The source commit for `orchestrator_service.proto`

## Manual Update

To update only `orchestrator_service.proto` and `../SOURCE_COMMIT`, run from the repository root:

```bash
npm run download-proto
# or
./scripts/download-proto.sh [branch-name]
```