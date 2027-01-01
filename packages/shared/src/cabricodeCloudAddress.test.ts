import { describe, expect, it } from "vite-plus/test";

import {
  buildCloudAddressLink,
  checkCloudAddress,
  parseCloudAddress,
  readCloudAddressLink,
} from "./cabricodeCloudAddress.ts";

const ORIGIN = "https://code.example.com";

describe("parseCloudAddress", () => {
  it.each([
    ["code.example.com", ORIGIN],
    ["  Code.Example.com/ ", ORIGIN],
    ["code.example.com:8443", `${ORIGIN}:8443`],
    [`${ORIGIN}/accept-invitation/abc?x=1#y`, ORIGIN],
  ])("accepts %s", (value, expected) => {
    expect(parseCloudAddress(value)).toBe(expected);
  });

  it.each([
    "",
    "http://code.example.com",
    "https://user:secret@code.example.com",
    "https://code.example.com@evil.example",
    "javascript://code.example.com",
    "two words",
    "https://",
  ])("rejects %s", (value) => {
    expect(parseCloudAddress(value)).toBeNull();
  });
});

describe("checkCloudAddress", () => {
  const health = {
    ok: true,
    service: "relay",
    cabricode: { webOrigin: "https://app.example.com" },
  };
  const check = (reply: () => Response) =>
    checkCloudAddress("code.example.com", async () => reply());

  it("learns the web app from the cloud and sends no credentials", async () => {
    const calls: Array<[string, RequestInit]> = [];
    const result = await checkCloudAddress("code.example.com", async (url, init) => {
      calls.push([url, init]);
      return Response.json(health);
    });
    expect(result).toEqual({
      status: "ok",
      relayUrl: ORIGIN,
      hostedAppUrl: "https://app.example.com",
    });
    expect(calls[0]![0]).toBe(`${ORIGIN}/health`);
    expect(calls[0]![1]).toMatchObject({ credentials: "omit", redirect: "error" });
  });

  it("refuses anything that is not a CabriCode Cloud", async () => {
    const notCloud = { status: "not-cloud" };
    expect(await check(() => new Response("<html></html>"))).toEqual(notCloud);
    expect(await check(() => Response.json({ ok: true, service: "relay" }))).toEqual(notCloud);
    expect(await check(() => new Response(null, { status: 404 }))).toEqual(notCloud);
    expect(
      await check(() =>
        Response.json({ ...health, cabricode: { webOrigin: "http://app.example" } }),
      ),
    ).toEqual(notCloud);
    const redirected = Response.json(health);
    Object.defineProperty(redirected, "url", { value: "https://evil.example/health" });
    expect(await check(() => redirected)).toEqual(notCloud);
  });

  it("tells a cloud that does not answer from a wrong address", async () => {
    expect(await check(() => new Response(null, { status: 502 }))).toEqual({
      status: "unreachable",
    });
    expect(
      await checkCloudAddress("code.example.com", () => Promise.reject(new TypeError("offline"))),
    ).toEqual({ status: "unreachable" });
    expect(await checkCloudAddress("http://code.example.com")).toEqual({ status: "invalid" });
  });
});

describe("cloud address links", () => {
  it("round-trips on every app scheme", () => {
    expect(buildCloudAddressLink(ORIGIN)).toBe("cabricode://connect?cloud=code.example.com");
    expect(readCloudAddressLink(buildCloudAddressLink(`${ORIGIN}:8443`, "cabricode-dev"))).toBe(
      `${ORIGIN}:8443`,
    );
  });

  it.each([
    "cabricode://pair?cloud=code.example.com",
    "cabricode://connect/extra?cloud=code.example.com",
    "cabricode://connect?cloud=http://code.example.com",
    "cabricode://connect",
    "https://connect?cloud=code.example.com",
  ])("ignores %s", (link) => {
    expect(readCloudAddressLink(link)).toBeNull();
  });
});
