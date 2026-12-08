// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { Metadata } from "@grpc/grpc-js";
import { Cookie, CookieJar } from "tough-cookie";

// Cookie.parse accepts non-token names and combined fields; never put those on the wire.
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~a-zA-Z0-9]+$/;
const COOKIE_VALUE = /^("?)[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*\1$/;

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

  const jar = new CookieJar(undefined, { allowSecureOnLocal: false });
  const receivedAt = new Date();
  for (const field of fields) {
    const cookie = typeof field === "string" ? Cookie.parse(field) : undefined;
    if (cookie && COOKIE_NAME.test(cookie.key) && COOKIE_VALUE.test(cookie.value)) {
      jar.setCookieSync(cookie, origin + requestPath, { ignoreError: true, now: receivedAt });
    }
  }

  return (metadata: Metadata, path: string): Metadata => {
    const existing = metadata.get("cookie");
    const names = new Set(
      existing.flatMap((header) => String(header).split(";")).map((pair) => pair.split("=", 1)[0].trim()),
    );
    let cookies: Cookie[];
    try {
      cookies = jar.getCookiesSync(origin + path);
    } catch {
      // A target that can't be used as a cookie domain must still be able to process work.
      return metadata;
    }
    const pairs = cookies
      // Max-Age starts at receipt, not the last time a retry accessed the jar.
      .filter((c) => !names.has(c.key) && (c.expiryTime(receivedAt) ?? Infinity) > Date.now())
      .map((c) => c.cookieString());
    if (!pairs.length) return metadata;
    const result = metadata.clone();
    result.set("cookie", [...existing, ...pairs].join("; "));
    return result;
  };
}
