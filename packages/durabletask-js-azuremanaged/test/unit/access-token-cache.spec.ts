// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { AccessTokenCache } from "../../src/access-token-cache";
import {
  AccessToken,
  AggregateAuthenticationError,
  AuthenticationError,
  AuthenticationRequiredError,
  CredentialUnavailableError,
  GetTokenOptions,
  TokenCredential,
} from "@azure/identity";

/**
 * Mock TokenCredential that tracks call counts and supports configurable delays.
 */
class MockTokenCredential implements TokenCredential {
  callCount = 0;
  private readonly tokenFactory: () => AccessToken | null;
  private readonly delay: number;

  constructor(
    tokenFactory?: () => AccessToken | null,
    delayMs: number = 0,
  ) {
    this.tokenFactory =
      tokenFactory ??
      (() => ({
        token: `token-${this.callCount}`,
        expiresOnTimestamp: Date.now() + 3600000,
      }));
    this.delay = delayMs;
  }

  async getToken(
    _scopes: string | string[],
    _options?: GetTokenOptions,
  ): Promise<AccessToken | null> {
    this.callCount++;
    if (this.delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delay));
    }
    return this.tokenFactory();
  }
}

describe("AccessTokenCache", () => {
  describe("basic caching", () => {
    it("should call credential.getToken on first call", async () => {
      const cred = new MockTokenCredential();
      const cache = new AccessTokenCache(cred, "scope");

      const token = await cache.getToken();

      expect(token).toBeDefined();
      expect(token.token).toContain("token-");
      expect(cred.callCount).toBe(1);
    });

    it("should return cached token on subsequent calls", async () => {
      const cred = new MockTokenCredential();
      const cache = new AccessTokenCache(cred, "scope");

      const token1 = await cache.getToken();
      const token2 = await cache.getToken();

      expect(token1).toBe(token2);
      expect(cred.callCount).toBe(1);
    });

    it("should refresh token when expired", async () => {
      let callNum = 0;
      const cred = new MockTokenCredential(() => {
        callNum++;
        return {
          token: `token-${callNum}`,
          // First token expires immediately (in the past), second lasts 1 hour
          expiresOnTimestamp: callNum === 1 ? Date.now() - 1000 : Date.now() + 3600000,
        };
      });
      const cache = new AccessTokenCache(cred, "scope", 0);

      const token1 = await cache.getToken();
      expect(token1.token).toBe("token-1");
      expect(cred.callCount).toBe(1);

      // Token is expired, should refresh
      const token2 = await cache.getToken();
      expect(token2.token).toBe("token-2");
      expect(cred.callCount).toBe(2);
    });

    it("should refresh when within margin of expiration", async () => {
      const marginMs = 60000; // 1 minute margin
      let callNum = 0;
      const cred = new MockTokenCredential(() => {
        callNum++;
        return {
          token: `token-${callNum}`,
          // First token expires within margin, second lasts 1 hour
          expiresOnTimestamp: callNum === 1 ? Date.now() + 30000 : Date.now() + 3600000,
        };
      });
      const cache = new AccessTokenCache(cred, "scope", marginMs);

      await cache.getToken();
      expect(cred.callCount).toBe(1);

      // Token is within margin, should refresh
      const token2 = await cache.getToken();
      expect(token2.token).toBe("token-2");
      expect(cred.callCount).toBe(2);
    });

    it("should refresh when refreshAfterTimestamp is in the past", async () => {
      let callNum = 0;
      const cred = new MockTokenCredential(() => {
        callNum++;
        return {
          token: `token-${callNum}`,
          expiresOnTimestamp: Date.now() + 3600000,
          // First token signals it should be refreshed now
          refreshAfterTimestamp: callNum === 1 ? Date.now() - 1000 : undefined,
        };
      });
      const cache = new AccessTokenCache(cred, "scope", 0);

      await cache.getToken();
      expect(cred.callCount).toBe(1);

      // refreshAfterTimestamp is in the past, should refresh
      const token2 = await cache.getToken();
      expect(token2.token).toBe("token-2");
      expect(cred.callCount).toBe(2);
    });
  });

  describe("error handling", () => {
    it("should throw when credential returns null", async () => {
      const cred = new MockTokenCredential(() => null);
      const cache = new AccessTokenCache(cred, "scope");

      await expect(cache.getToken()).rejects.toThrow(
        "Failed to obtain access token from credential",
      );
    });

    it("should propagate credential errors", async () => {
      const cred: TokenCredential = {
        getToken: async () => {
          throw new Error("Network error");
        },
      };
      const cache = new AccessTokenCache(cred, "scope");

      await expect(cache.getToken()).rejects.toThrow("Network error");
    });

    it("should allow retry after a failed fetch", async () => {
      let callNum = 0;
      const cred: TokenCredential = {
        getToken: async () => {
          callNum++;
          if (callNum === 1) {
            throw new Error("Transient error");
          }
          return {
            token: "recovered-token",
            expiresOnTimestamp: Date.now() + 3600000,
          };
        },
      };
      const cache = new AccessTokenCache(cred, "scope");

      await expect(cache.getToken()).rejects.toThrow("Transient error");

      // Second call should succeed since pendingTokenFetch was cleared
      const token = await cache.getToken();
      expect(token.token).toBe("recovered-token");
    });
  });

  describe("proactive refresh failures", () => {
    const cached = Object.freeze({ token: "cached", expiresOnTimestamp: 100 });
    const abortError = new DOMException("Cancelled", "AbortError");

    async function primeCache(token: AccessToken = cached, marginMs?: number) {
      const getToken = jest.fn<Promise<AccessToken | null>, []>().mockResolvedValueOnce(token);
      const cache = new AccessTokenCache({ getToken }, "scope", marginMs);
      await cache.getToken();
      return { cache, getToken };
    }

    beforeEach(() => {
      jest.useFakeTimers({ now: 0 });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it.each([
      { trigger: "expiry margin", token: cached, now: 99, error: new Error("Service unavailable") },
      {
        trigger: "refreshAfterTimestamp",
        token: { ...cached, refreshAfterTimestamp: 10 },
        now: 11,
        error: new AuthenticationError(503, "Service unavailable"),
      },
    ])("shares the fallback for $trigger and retries on the next call", async ({ token, now, error }) => {
      const { cache, getToken } = await primeCache(token, 5);
      const fresh = { token: "fresh", expiresOnTimestamp: 200 };
      getToken.mockRejectedValueOnce(error).mockResolvedValueOnce(fresh);
      jest.setSystemTime(now);

      const results = await Promise.all([cache.getToken(), cache.getToken()]);

      expect(getToken).toHaveBeenCalledTimes(2);
      expect(results[0]).toBe(token);
      expect(results[1]).toBe(token);
      await expect(cache.getToken()).resolves.toBe(fresh);
      await expect(cache.getToken()).resolves.toBe(fresh);
      expect(getToken).toHaveBeenCalledTimes(3);
    });

    it("does not share a fallback with a caller arriving at expiry", async () => {
      const { cache, getToken } = await primeCache();
      const failure = new Error("Service unavailable");
      getToken.mockRejectedValue(failure);

      const first = cache.getToken();
      await Promise.resolve(); // Let the credential reject before the next caller arrives.
      jest.setSystemTime(cached.expiresOnTimestamp);
      const [, atExpiry] = await Promise.allSettled([first, cache.getToken()]);
      expect(atExpiry).toEqual({ status: "rejected", reason: failure });
    });

    it("propagates the original error if the token expires during refresh", async () => {
      const { cache, getToken } = await primeCache();
      const failure = new Error("Service unavailable");
      getToken.mockRejectedValueOnce(failure);

      const pending = cache.getToken();
      jest.setSystemTime(cached.expiresOnTimestamp);
      await expect(pending).rejects.toBe(failure);
    });

    it("requires a new token at exact expiry even with a zero margin", async () => {
      const { cache, getToken } = await primeCache(cached, 0);
      const failure = new Error("Service unavailable");
      getToken.mockRejectedValueOnce(failure);

      jest.setSystemTime(cached.expiresOnTimestamp);
      await expect(cache.getToken()).rejects.toBe(failure);
    });

    it.each([
      ["cancellation", abortError],
      ["wrapped cancellation", new CredentialUnavailableError("Unavailable", { cause: abortError })],
      ["required sign-in", new AuthenticationRequiredError({ scopes: ["scope"] })],
      ["chained sign-in", new AggregateAuthenticationError([new AuthenticationRequiredError({ scopes: ["scope"] })])],
      ["authentication denial", new AuthenticationError(401, "Unauthorized")],
    ])("does not mask %s on refresh", async (_kind, failure) => {
      const { cache, getToken } = await primeCache();
      getToken.mockRejectedValueOnce(failure);

      await expect(cache.getToken()).rejects.toBe(failure);
    });

    it("still fails when the credential returns null", async () => {
      const { cache, getToken } = await primeCache();
      getToken.mockResolvedValueOnce(null);

      await expect(cache.getToken()).rejects.toThrow("Failed to obtain access token from credential");
    });

    it("does not give a fallback token to a cancelled caller sharing a refresh", async () => {
      const { cache, getToken } = await primeCache();
      getToken.mockRejectedValueOnce(new Error("Service unavailable"));

      const controller = new AbortController();
      const first = cache.getToken();
      const cancelled = cache.getToken({ abortSignal: controller.signal });
      controller.abort(new Error("Stopped"));

      await Promise.all([
        expect(first).resolves.toBe(cached),
        expect(cancelled).rejects.toBe(controller.signal.reason),
      ]);
    });
  });

  describe("concurrent access (race condition prevention)", () => {
    it("should make only one credential call when multiple callers request simultaneously", async () => {
      const cred = new MockTokenCredential(
        () => ({
          token: "shared-token",
          expiresOnTimestamp: Date.now() + 3600000,
        }),
        50, // 50ms delay to simulate network call
      );
      const cache = new AccessTokenCache(cred, "scope");

      // Launch 10 concurrent getToken calls
      const promises = Array.from({ length: 10 }, () => cache.getToken());
      const results = await Promise.all(promises);

      // All should get the same token
      for (const result of results) {
        expect(result.token).toBe("shared-token");
      }

      // Only ONE credential call should have been made
      expect(cred.callCount).toBe(1);
    });

    it("should share the same promise for concurrent callers during token refresh", async () => {
      let callNum = 0;
      const cred = new MockTokenCredential(
        () => {
          callNum++;
          return {
            token: `token-${callNum}`,
            // First token expires immediately
            expiresOnTimestamp: callNum === 1 ? Date.now() - 1000 : Date.now() + 3600000,
          };
        },
        50,
      );
      const cache = new AccessTokenCache(cred, "scope", 0);

      // First call to populate cache with an expired token
      await cache.getToken();
      expect(cred.callCount).toBe(1);

      // Now launch concurrent refresh requests
      const promises = Array.from({ length: 5 }, () => cache.getToken());
      const results = await Promise.all(promises);

      // All should get the refreshed token
      for (const result of results) {
        expect(result.token).toBe("token-2");
      }

      // Only one additional credential call should have been made
      expect(cred.callCount).toBe(2);
    });

    it("should clear pending fetch on error so subsequent callers can retry", async () => {
      let callNum = 0;
      const cred: TokenCredential = {
        getToken: async () => {
          callNum++;
          if (callNum === 1) {
            await new Promise((resolve) => setTimeout(resolve, 50));
            throw new Error("Auth service unavailable");
          }
          return {
            token: "success-token",
            expiresOnTimestamp: Date.now() + 3600000,
          };
        },
      };
      const cache = new AccessTokenCache(cred, "scope");

      // Multiple concurrent calls - all should fail together
      const failingPromises = Array.from({ length: 3 }, () => cache.getToken());
      const settledResults = await Promise.allSettled(failingPromises);

      for (const result of settledResults) {
        expect(result.status).toBe("rejected");
      }

      // After failure, pendingTokenFetch should be cleared
      // Next call should succeed
      const token = await cache.getToken();
      expect(token.token).toBe("success-token");
    });
  });
});
