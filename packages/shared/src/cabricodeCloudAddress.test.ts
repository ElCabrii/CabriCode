import { describe, expect, it } from "vite-plus/test";

import {
  buildCloudAddressLink,
  checkCloudAddress,
  createCloudAddressStore,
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

describe("createCloudAddressStore", () => {
  const entered = {
    relayUrl: "https://relay.acme.example",
    hostedAppUrl: "https://code.acme.example",
  };
  /** Each call is the app after a restart, on the same phone. */
  const phone = (initial: string | null = null, olderTokens: string | null = null) => {
    let stored = initial;
    return (isLocked = () => false) => {
      const read = (value: string | null) => {
        if (isLocked()) throw new Error("User interaction is not allowed.");
        return value;
      };
      return createCloudAddressStore({
        read: () => read(stored),
        write: (json) => void (stored = json),
        readOlderTokens: () => read(olderTokens),
      });
    };
  };

  it("keeps an entered address, and opens sign-in once after the restart", () => {
    const launch = phone();
    const first = launch();
    expect(first.current()).toBeNull();
    first.save({ ...entered, signInNext: true });

    const second = launch();
    expect(second.current()).toMatchObject(entered);
    expect([second.takeSignInNext(), second.takeSignInNext()]).toEqual([true, false]);
    expect(launch().takeSignInNext()).toBe(false);
    expect(launch().current()).toMatchObject(entered);
  });

  it("reads the address once the phone is unlocked", () => {
    let locked = true;
    const store = phone(JSON.stringify(entered))(() => locked);
    expect(store.current()).toBeNull();
    locked = false;
    expect(store.current()).toMatchObject(entered);
  });

  it.each([
    ["relay tokens", { entries: [{ relayUrl: "https://old.example" }] }],
    ["session", { token: "session", relayUrl: "https://old.example" }],
  ])("keeps the cloud an older build had built in, which its %s name", (_kind, older) => {
    const launch = phone(null, JSON.stringify(older));
    expect(launch(() => true).recover()).toBeNull();
    expect(launch().current()).toBeNull();
    expect(launch().recover()?.relayUrl).toBe("https://old.example");
    expect(launch().current()?.relayUrl).toBe("https://old.example");
  });

  it.each(["http://relay.acme.example", "https://user:pass@relay.acme.example", "nonsense", 1])(
    "ignores a stored %s",
    (relayUrl) => {
      expect(phone(JSON.stringify({ ...entered, relayUrl }))().current()).toBeNull();
      const tokens = JSON.stringify({ entries: [{ relayUrl }] });
      expect(phone("{", tokens)().recover()).toBeNull();
    },
  );
});
