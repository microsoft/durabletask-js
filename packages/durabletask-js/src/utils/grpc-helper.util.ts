// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as grpc from "@grpc/grpc-js";

/**
 * Type for a function that generates gRPC metadata (e.g., for taskhub, auth tokens).
 */
export type MetadataGenerator = () => Promise<grpc.Metadata>;

/** Cancels only the consumer's wait; the generator's eventual outcome remains observed. */
export async function getMetadata(generator: MetadataGenerator, signal?: AbortSignal): Promise<grpc.Metadata> {
  signal?.throwIfAborted();
  if (!signal) return generator();

  let onAbort = () => {};
  try {
    return await new Promise<grpc.Metadata>((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      void generator().then(resolve, reject);
    });
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Promisifies a gRPC unary call with metadata support.
 *
 * @param method The gRPC method to call (must be bound to the stub).
 * @param req The request object.
 * @param metadataGenerator Optional function to generate metadata for the call.
 * @param signal Optional signal that cancels the call.
 * @param mapRpcError Optional translation for errors returned by the RPC, not metadata or cancellation errors.
 * @returns A promise that resolves with the response or rejects with an error.
 */
export async function callWithMetadata<TReq, TRes>(
  method: (
    req: TReq,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: TRes) => void,
  ) => grpc.ClientUnaryCall,
  req: TReq,
  metadataGenerator?: MetadataGenerator,
  signal?: AbortSignal,
  mapRpcError?: (error: grpc.ServiceError) => Error,
): Promise<TRes> {
  const metadata = metadataGenerator ? await getMetadata(metadataGenerator, signal) : new grpc.Metadata();
  if (signal?.aborted) {
    throw signal.reason;
  }

  let onAbort = () => {};
  try {
    return await new Promise<TRes>((resolve, reject) => {
      let call: grpc.ClientUnaryCall | undefined = undefined;
      onAbort = () => {
        reject(signal?.reason);
        call?.cancel();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      call = method(req, metadata, (error, response) => {
        if (error) {
          reject(mapRpcError ? mapRpcError(error) : error);
        } else {
          resolve(response);
        }
      });
      // A synchronous interceptor can abort before the handle exists. Let grpc-js
      // finish its queued startup before cancelling, or it can still dispatch the RPC.
      if (signal?.aborted) {
        setImmediate(() => call.cancel());
      }
    });
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
