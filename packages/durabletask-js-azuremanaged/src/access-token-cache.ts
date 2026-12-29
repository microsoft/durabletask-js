// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { AccessToken, GetTokenOptions, TokenCredential } from "@azure/identity";
import { AzureLoggerAdapter } from "./azure-logger-adapter";

/**
 * Caches access tokens for Azure authentication.
 * This class is used by both client and worker components to authenticate with Azure-managed Durable Task services.
 */
export class AccessTokenCache {
  private readonly credential: TokenCredential;
  private readonly scopes: string | string[];
  private readonly margin: number;
  private cachedToken: AccessToken | null = null;
  private pendingTokenFetch: Promise<AccessToken | null> | null = null;

  /**
   * Creates a new instance of the AccessTokenCache.
   *
   * @param credential The token credential to use for obtaining tokens.
   * @param scopes The scopes for which to obtain the token.
   * @param marginMs The time margin in milliseconds before token expiration to refresh the token. Default is 5 minutes.
   */
  constructor(credential: TokenCredential, scopes: string | string[], marginMs: number = 5 * 60 * 1000) {
    this.credential = credential;
    this.scopes = scopes;
    this.margin = marginMs;
  }

  /**
   * Checks whether the cached token needs to be refreshed.
   */
  private needsRefresh(token: AccessToken): boolean {
    const now = Date.now();
    const nowWithMargin = now + this.margin;
    return (
      token.expiresOnTimestamp <= now ||
      token.expiresOnTimestamp < nowWithMargin ||
      (token.refreshAfterTimestamp !== undefined && token.refreshAfterTimestamp < nowWithMargin)
    );
  }

  /**
   * Gets a valid access token, refreshing it if necessary.
   *
   * When multiple concurrent callers need a new token, only one credential
   * request is made. All callers share the same in-flight promise.
   * If a proactive refresh fails transiently, the cached token can still be
   * used before its original expiry. The next call retries the refresh.
   *
   * @param options Optional token request options.
   * @returns A promise that resolves to a valid access token.
   */
  async getToken(options?: GetTokenOptions): Promise<AccessToken> {
    const cached = this.cachedToken;
    if (cached && !this.needsRefresh(cached)) {
      return cached;
    }

    const firstCaller = !this.pendingTokenFetch;
    this.pendingTokenFetch ??= this.fetchToken(options).finally(() => {
      this.pendingTokenFetch = null;
    });

    let token: AccessToken | null;
    try {
      token = await this.pendingTokenFetch;
    } catch (error) {
      // Share the fetch, not the fallback: a waiter may have cancelled or reached expiry.
      if (cached && cached.expiresOnTimestamp > Date.now() && canFallBack(error)) {
        const signal = options?.abortSignal;
        if (signal?.aborted) {
          throw "reason" in signal ? signal.reason : error;
        }
        if (firstCaller) {
          AzureLoggerAdapter.warn("Access token refresh failed; using the unexpired cached token.");
        }
        return cached;
      }
      throw error;
    }

    if (!token) {
      throw new Error("Failed to obtain access token from credential");
    }
    return token;
  }

  private async fetchToken(options?: GetTokenOptions): Promise<AccessToken | null> {
    const token = await this.credential.getToken(this.scopes, options);
    if (token) {
      this.cachedToken = token;
    }
    return token;
  }
}

function canFallBack(error: unknown, seen = new Set<Error>()): boolean {
  if (
    !(error instanceof Error) ||
    seen.has(error) ||
    error.name === "AbortError" ||
    ("code" in error && error.code === "ABORT_ERR") ||
    error.name === "AuthenticationRequiredError"
  ) {
    return false;
  }
  seen.add(error);
  // Azure Identity can wrap a cancellation or sign-in challenge in a credential chain.
  if (error.cause !== undefined && !canFallBack(error.cause, seen)) {
    return false;
  }
  if ("errors" in error && Array.isArray(error.errors) && !error.errors.every((inner) => canFallBack(inner, seen))) {
    return false;
  }
  if ("statusCode" in error && typeof error.statusCode === "number") {
    return error.statusCode === 408 || error.statusCode === 429 || error.statusCode >= 500;
  }
  return error.name !== "AuthenticationError";
}
