// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { Metadata } from "@grpc/grpc-js";
import { Cookie, CookieJar, pathMatch } from "tough-cookie";

// Cookie.parse accepts non-token names and combined fields; never put those on the wire.
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~a-zA-Z0-9]+$/;
const COOKIE_VALUE = /^("?)[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*\1$/;
const MAX_COOKIES = 8;
const MAX_COOKIE_BYTES = 4096;

/** Capture only Set-Cookie fields from one response, never headers or trailers from other calls. */
export function responseCookies(headers: Metadata, authority: string, secure: boolean, requestPath: string) {
  const fields = headers.get("set-cookie");
  if (!fields.length || !authority || /[/\\@?#%\s]/.test(authority)) return;
  let origin: string;
  try {
    origin = new URL(`${secure ? "https" : "http"}://${authority}`).origin;
  } catch {
    return;
  }

  const cookies: { key: string; pair: string; path: string; domain: string; expires: number }[] = [];
  const receivedAt = new Date();
  let pairBytes = 0;
  for (const field of fields) {
    if (typeof field !== "string" || field.length > MAX_COOKIE_BYTES) continue;
    const parsed = Cookie.parse(field);
    if (!parsed || !COOKIE_NAME.test(parsed.key) || !COOKIE_VALUE.test(parsed.value)) continue;
    // Validate against the origin before admitting or replacing an entry in the bounded stream snapshot.
    const jar = new CookieJar(undefined, { allowSecureOnLocal: false });
    const cookie = jar.setCookieSync(parsed, origin + requestPath, { ignoreError: true, now: receivedAt });
    if (!cookie?.domain || !cookie.path) continue;
    const { key, path, domain } = cookie;
    const index = cookies.findIndex((c) => c.key === key && c.path === path && c.domain === domain);
    const previousLength = cookies[index]?.pair.length ?? 0;
    const expires = cookie.expiryTime(receivedAt) ?? Infinity;
    if (expires <= receivedAt.getTime()) {
      if (index !== -1) {
        cookies.splice(index, 1);
        pairBytes -= previousLength;
      }
      continue;
    }
    const pair = cookie.cookieString(); // Strict cookie pairs are ASCII.
    const count = cookies.length + (index === -1 ? 1 : 0);
    const nextBytes = pairBytes - previousLength + pair.length;
    if (count > MAX_COOKIES || nextBytes + 2 * (count - 1) > MAX_COOKIE_BYTES) continue;
    cookies[index === -1 ? cookies.length : index] = { key, pair, path, domain, expires };
    pairBytes = nextBytes;
  }
  if (!cookies.length) return;
  // RFC cookie order: longer paths first, keeping insertion order for equal-length paths.
  cookies.sort((a, b) => b.path.length - a.path.length);

  return (metadata: Metadata, path: string): Metadata => {
    const existing = metadata.get("cookie");
    const names = new Set(
      existing.flatMap((header) => String(header).split(";")).map((pair) => pair.split("=", 1)[0].trim()),
    );
    const pairs = cookies
      .filter((c) => !names.has(c.key) && c.expires > Date.now() && pathMatch(path, c.path))
      .map((c) => c.pair);
    if (!pairs.length) return metadata;
    const result = metadata.clone();
    result.set("cookie", [...existing, ...pairs].join("; "));
    return result;
  };
}
