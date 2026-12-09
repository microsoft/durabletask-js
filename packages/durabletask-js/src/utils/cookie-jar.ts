// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { isIP } from "node:net";
import * as grpc from "@grpc/grpc-js";

const COOKIE = "cookie";
const SET_COOKIE = "set-cookie";
// Targets that are not a host name, so there is no cookie domain to match.
const NON_HOST_TARGET = /^(ipv4|ipv6|unix|unix-abstract|vsock|xds):/i;
// A cookie name is an HTTP token and a value is cookie-octets (RFC 6265). Anything else
// would make grpc-js Metadata throw when the cookie is sent back.
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_OCTETS = String.raw`[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*`;
const COOKIE_VALUE = new RegExp(`^(?:"${COOKIE_OCTETS}"|${COOKIE_OCTETS})$`);
// Limits in the range browsers and .NET's CookieContainer use. A backend that keeps setting new
// cookies must not grow the `cookie` header until every call fails.
const MAX_COOKIES = 50;
const MAX_COOKIE_LENGTH = 4096;

interface StoredCookie {
  name: string;
  value: string;
  path: string;
  secure: boolean;
  expiresAt?: number;
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  return (
    requestPath === cookiePath ||
    (requestPath.startsWith(cookiePath) && (cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/"))
  );
}

/**
 * Remembers the cookies a backend sets, the way an HTTP client does.
 *
 * The jar only ever serves the one host it was built for, so a cookie cannot reach another host.
 */
export class CookieJar {
  // shortcut: no public-suffix check or ordering by path length, and cookies are keyed by name and
  // path only (a host-only and a Domain cookie of the same name replace each other). The backend is
  // one trusted host that sets a few cookies. Revisit if a backend sets several with one name.
  private readonly _cookies = new Map<string, StoredCookie>();

  constructor(
    private readonly _host: string,
    private readonly _secure: boolean,
  ) {}

  /** The `cookie` header value for a call to `requestPath`, or undefined when no cookie applies. */
  header(requestPath: string): string | undefined {
    const now = Date.now();
    const pairs: string[] = [];
    for (const [key, cookie] of this._cookies) {
      if (cookie.expiresAt !== undefined && cookie.expiresAt <= now) {
        this._cookies.delete(key);
      } else if ((this._secure || !cookie.secure) && pathMatches(requestPath, cookie.path)) {
        pairs.push(`${cookie.name}=${cookie.value}`);
      }
    }
    return pairs.length > 0 ? pairs.join("; ") : undefined;
  }

  /** Applies one `set-cookie` header received for a call to `requestPath`. */
  learn(setCookie: string, requestPath: string): void {
    const [pair, ...attributes] = setCookie.split(";");
    const separator = pair.indexOf("=");
    if (separator < 1) return;
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    if (!COOKIE_NAME.test(name) || !COOKIE_VALUE.test(value) || name.length + value.length > MAX_COOKIE_LENGTH) return;

    const slash = requestPath.lastIndexOf("/");
    let path = slash > 0 ? requestPath.slice(0, slash) : "/";
    let secure = false;
    let expiresAt: number | undefined;
    let maxAgeSeconds: number | undefined;
    for (const attribute of attributes) {
      const equals = attribute.indexOf("=");
      const attributeName = (equals < 0 ? attribute : attribute.slice(0, equals)).trim().toLowerCase();
      const attributeValue = equals < 0 ? "" : attribute.slice(equals + 1).trim();
      if (attributeName === "path" && attributeValue.startsWith("/")) {
        path = attributeValue;
      } else if (attributeName === "domain" && attributeValue) {
        const domain = attributeValue.replace(/^\./, "").toLowerCase();
        if (domain !== this._host && (isIP(this._host) || !this._host.endsWith(`.${domain}`))) return;
      } else if (attributeName === "secure") {
        secure = true;
      } else if (attributeName === "max-age" && /^-?\d+$/.test(attributeValue)) {
        maxAgeSeconds = Number(attributeValue);
      } else if (attributeName === "expires" && !Number.isNaN(Date.parse(attributeValue))) {
        expiresAt = Date.parse(attributeValue);
      }
    }
    if (maxAgeSeconds !== undefined) expiresAt = Date.now() + maxAgeSeconds * 1000;

    const key = `${name}\0${path}`;
    if (expiresAt !== undefined && expiresAt <= Date.now()) {
      this._cookies.delete(key);
    } else {
      this._cookies.set(key, { name, value, path, secure, expiresAt });
      // Over the limit, drop the cookie that was added first.
      if (this._cookies.size > MAX_COOKIES) this._cookies.delete(this._cookies.keys().next().value as string);
    }
  }
}

/** The host the server sees, or undefined when there is no host name to scope cookies to. */
function cookieHost(hostAddress: string, options: grpc.ChannelOptions | undefined): string | undefined {
  const authority: unknown = options?.["grpc.default_authority"];
  let target = typeof authority === "string" && authority ? authority : hostAddress;
  if (NON_HOST_TARGET.test(target)) return undefined;
  target = target.replace(/^dns:(\/\/[^/]*\/)?/i, "");
  try {
    return new URL(`http://${target}`).hostname || undefined;
  } catch {
    return undefined;
  }
}

function cookieInterceptor(jar: CookieJar): grpc.Interceptor {
  return (options, nextCall) => {
    const path = options.method_definition.path;
    return new grpc.InterceptingCall(nextCall(options), {
      start: (metadata, listener, next) => {
        // shortcut: a call that carries its own cookie header wins and the jar is neither read nor
        // updated for it, instead of merging by name. Revisit if a caller needs both.
        // shortcut: cookies that a CallCredentials adds are merged after interceptors run, so one with
        // the same name as a jar cookie is sent twice. Revisit if credentials start to set cookies.
        const useJar = metadata.get(COOKIE).length === 0;
        const cookie = useJar ? jar.header(path) : undefined;
        if (cookie) {
          metadata = metadata.clone();
          metadata.set(COOKIE, cookie);
        }
        // One header at a time, in the order they arrive, so a later delete beats an earlier set.
        const learn = (received?: grpc.Metadata) => {
          if (!useJar) return;
          for (const value of received?.get(SET_COOKIE) ?? []) {
            if (typeof value === "string") jar.learn(value, path);
          }
        };
        next(metadata, {
          onReceiveMetadata: (received, forward) => {
            learn(received);
            forward(received);
          },
          // shortcut: grpc-js retries run below interceptors, so a cookie set only by a failed attempt that
          // is retried transparently is not seen here. Revisit if a backend sets cookies on such failures.
          onReceiveStatus: (status, forward) => {
            learn(status.metadata);
            forward(status);
          },
        });
      },
    });
  };
}

/**
 * Adds one cookie jar to a client's or worker's channel options. Every channel created from the
 * returned options, including the ones a worker recreates after a failure, shares that jar.
 */
export function withCookieJar(
  options: grpc.ChannelOptions | undefined,
  hostAddress: string | undefined,
  secure: boolean,
): grpc.ChannelOptions | undefined {
  const host = hostAddress === undefined ? undefined : cookieHost(hostAddress, options);
  if (host === undefined) return options;

  const interceptor = cookieInterceptor(new CookieJar(host, secure));
  // grpc-js rejects options that set both lists. The jar goes last so it also sees the caller's metadata.
  if (options?.interceptor_providers) {
    return { ...options, interceptor_providers: [...options.interceptor_providers, () => interceptor] };
  }
  return { ...options, interceptors: [...(options?.interceptors ?? []), interceptor] };
}
