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
// The limits of .NET's CookieContainer: 20 cookies per host and 4096 bytes per cookie, so a backend
// that keeps setting new cookies cannot grow the jar without bound.
// shortcut: the whole `cookie` header is not capped either, as in .NET, so a backend that sets 20 cookies of
// nearly 4096 bytes would break its own calls. Revisit if a backend is not trusted to set small cookies.
const MAX_COOKIES = 20;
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

  /**
   * The `cookie` header value for a call to `requestPath`, or undefined when no cookie applies.
   * Cookies named in `exclude` are left out, because the caller sets them itself.
   */
  header(requestPath: string, exclude?: ReadonlySet<string>): string | undefined {
    const now = Date.now();
    const pairs: string[] = [];
    for (const [key, cookie] of this._cookies) {
      if (cookie.expiresAt !== undefined && cookie.expiresAt <= now) {
        this._cookies.delete(key);
      } else if (
        (this._secure || !cookie.secure) &&
        !exclude?.has(cookie.name) &&
        pathMatches(requestPath, cookie.path)
      ) {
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
    // Delete first, so a refreshed cookie moves to the end of the Map and is the last to be evicted.
    this._cookies.delete(key);
    if (expiresAt !== undefined && expiresAt <= Date.now()) return;
    // At the limit, drop the cookie that was set least recently.
    if (this._cookies.size >= MAX_COOKIES) this._cookies.delete(this._cookies.keys().next().value as string);
    this._cookies.set(key, { name, value, path, secure, expiresAt });
  }
}

/** The names of the cookies in the `cookie` header values a caller set. */
function cookieNames(values: grpc.MetadataValue[]): Set<string> {
  const names = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    for (const pair of value.split(";")) names.add(pair.split("=", 1)[0].trim());
  }
  return names;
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

function cookieInterceptor(jar: CookieJar, host: string): grpc.Interceptor {
  return (options, nextCall) => {
    if (options.host !== undefined && cookieHost(options.host, undefined) !== host) {
      return new grpc.InterceptingCall(nextCall(options));
    }

    const path = options.method_definition.path;
    return new grpc.InterceptingCall(nextCall(options), {
      start: (metadata, listener, next) => {
        // A cookie the caller sets by name wins, and the jar adds the others.
        // shortcut: cookies that a CallCredentials adds are merged after interceptors run, so one with
        // the same name as a jar cookie is sent twice. Revisit if credentials start to set cookies.
        const cookie = jar.header(path, cookieNames(metadata.get(COOKIE)));
        if (cookie) {
          metadata = metadata.clone();
          metadata.add(COOKIE, cookie);
        }
        // One header at a time, in the order they arrive, so a later delete beats an earlier set.
        const learn = (received?: grpc.Metadata) => {
          for (const value of received?.get(SET_COOKIE) ?? []) {
            if (typeof value === "string") jar.learn(value, path);
          }
        };
        next(metadata, {
          onReceiveMetadata: (received, forward) => {
            learn(received);
            forward(received);
          },
          // shortcut: grpc-js retries run below interceptors, so a retried call reuses the cookie of its first
          // attempt, and a cookie set only by an attempt that is retried is not seen here. The next call
          // carries what the last attempt set. Revisit if a backend sets cookies on failures it retries.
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
 * A caller that supplies its own channel, channel factory or call transformer gets no jar, because
 * those can send a call somewhere other than the host the jar was built for. Calls that override
 * the per-call host to another hostname bypass the jar too.
 */
export function withCookieJar(
  options: grpc.ChannelOptions | undefined,
  hostAddress: string | undefined,
  secure: boolean,
): grpc.ChannelOptions | undefined {
  const host = hostAddress === undefined ? undefined : cookieHost(hostAddress, options);
  const custom = options?.channelOverride || options?.channelFactoryOverride || options?.callInvocationTransformer;
  if (host === undefined || custom) return options;

  const interceptor = cookieInterceptor(new CookieJar(host, secure), host);
  // grpc-js rejects options that set both lists. The jar goes last so it also sees the caller's metadata.
  if (options?.interceptor_providers?.length) {
    return { ...options, interceptor_providers: [...options.interceptor_providers, () => interceptor] };
  }
  return { ...options, interceptors: [...(options?.interceptors ?? []), interceptor] };
}
