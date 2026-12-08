// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { Metadata } from "@grpc/grpc-js";
import { responseCookies } from "../src/utils/response-cookies";

describe("work stream response cookies", () => {
  const intake = "/work/intake";
  const complete = "/work/complete";
  function capture(fields: string[], secure = true, authority = "worker.example.test:443") {
    const headers = new Metadata();
    for (const field of fields) headers.add("set-cookie", field);
    return responseCookies(headers, authority, secure, intake)!;
  }

  it("returns only valid cookie pairs matching the RPC path, domain and scheme", () => {
    const decorate = capture([
      "__Host-route=west==; Path=/; Secure; HttpOnly; SameSite=Strict",
      "service=one; Domain=example.test",
      "detail=two; Path=/work/complete",
      "other=ignored; Domain=other.example.test",
      "invalid name=ignored",
      "combined=ignored, extra=ignored",
      "__Host-invalid=ignored; Path=/",
      "expired=ignored; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
      "removed=ignored; Max-Age=0",
    ]);
    const metadata = new Metadata();
    metadata.set("authorization", "test-auth");
    const followUp = decorate(metadata, complete);
    expect(followUp.get("cookie")).toEqual(["detail=two; service=one; __Host-route=west=="]);
    expect(followUp.get("authorization")).toEqual(["test-auth"]);
    expect(followUp.get("set-cookie")).toEqual([]);
    expect(metadata.get("cookie")).toEqual([]);
    expect(decorate(metadata, "/workshop/complete").get("cookie")).toEqual(["__Host-route=west=="]);
  });

  it("never treats a plaintext loopback as secure or replaces an explicit cookie", () => {
    const decorate = capture(["route=new", "other=plain", "secure=secret; Secure"], false, "127.0.0.1:4001");
    const metadata = new Metadata();
    metadata.set("cookie", "route=caller; session=user");
    expect(decorate(metadata, complete).get("cookie")).toEqual(["route=caller; session=user; other=plain"]);
    expect(metadata.get("cookie")).toEqual(["route=caller; session=user"]);
    expect(decorate(metadata, "/unrelated")).toBe(metadata);
  });

  it("does not extend a cookie's Max-Age on retry", () => {
    jest.useFakeTimers();
    try {
      const decorate = capture(["route=short; Max-Age=2"]);
      jest.advanceTimersByTime(1500);
      expect(decorate(new Metadata(), complete).get("cookie")).toEqual(["route=short"]);
      jest.advanceTimersByTime(600);
      expect(decorate(new Metadata(), complete).get("cookie")).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });
});
