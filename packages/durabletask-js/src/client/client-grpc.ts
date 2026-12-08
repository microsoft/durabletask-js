// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as stubs from "../proto/orchestrator_service_grpc_pb";
import * as grpc from "@grpc/grpc-js";
import { responseCookies } from "../utils/response-cookies";

export class GrpcClient {
  private readonly _hostAddress: string;
  private readonly _tls: boolean;
  private readonly _options: grpc.ChannelOptions;
  private readonly _credentials: grpc.ChannelCredentials;
  private _stub: stubs.TaskHubSidecarServiceClient;

  /**
   * Creates a new GrpcClient instance.
   *
   * @param hostAddress The host address to connect to. Defaults to "localhost:4001".
   * @param options gRPC channel options.
   * @param useTLS Whether to use TLS. Defaults to false.
   * @param credentials Optional pre-configured channel credentials. If provided, useTLS is ignored.
   */
  constructor(
    hostAddress: string = "localhost:4001",
    options: grpc.ChannelOptions = {},
    useTLS: boolean = false,
    credentials?: grpc.ChannelCredentials,
  ) {
    this._hostAddress = hostAddress;
    this._tls = useTLS;
    this._options = this._generateChannelOptions(options);
    this._credentials = credentials ?? this._generateCredentials();
    this._stub = this._generateClient();
  }

  get stub(): stubs.TaskHubSidecarServiceClient {
    return this._stub;
  }

  /** A non-owning stub for follow-up calls from this stream, sharing the original channel and credentials. */
  withResponseCookies(
    headers: grpc.Metadata,
    stream: grpc.ClientReadableStream<unknown>,
    requestPath: string,
  ): stubs.TaskHubSidecarServiceClient {
    const options: grpc.ClientOptions = this._options;
    // Custom dispatch can change the channel or authority per call. Don't guess the cookie origin in that case.
    if (
      !headers.get("set-cookie").length ||
      options.channelOverride ||
      options.channelFactoryOverride ||
      options.callInvocationTransformer ||
      options.interceptors?.length ||
      options.interceptor_providers?.length
    ) {
      return this._stub;
    }

    // Use the logical HTTP authority, not the IP of the resolved subchannel (or a CONNECT proxy).
    const target = this._hostAddress.replace(/^(?:dns|ipv[46]):(?:\/\/[^/]*\/)?/, "");
    const authority =
      options["grpc.default_authority"] || (/^ipv[46]:/.test(this._hostAddress) ? target.split(",")[0] : target);
    const decorate = responseCookies(
      headers,
      authority,
      stream.getAuthContext()?.transportSecurityType === "ssl",
      requestPath,
    );
    if (!decorate) return this._stub;
    return new stubs.TaskHubSidecarServiceClient(this._hostAddress, this._credentials, {
      channelOverride: this._stub.getChannel(),
      callInvocationTransformer: (call) => ({
        ...call,
        metadata: decorate(call.metadata, call.methodDefinition.path),
      }),
    });
  }

  _generateClient(): stubs.TaskHubSidecarServiceClient {
    return new stubs.TaskHubSidecarServiceClient(this._hostAddress, this._credentials, this._options);
  }

  _generateCredentials(): grpc.ChannelCredentials {
    if (this._tls) {
      return grpc.ChannelCredentials.createSsl();
    }
    return grpc.ChannelCredentials.createInsecure();
  }

  _generateChannelOptions(options: grpc.ChannelOptions = {}): grpc.ChannelOptions {
    const defaultOptions: Partial<grpc.ClientOptions> = {
      "grpc.max_receive_message_length": -1,
      "grpc.max_send_message_length": -1,
      "grpc.primary_user_agent": "durabletask-js",
    };
    return {
      ...defaultOptions,
      ...options,
    };
  }
}
