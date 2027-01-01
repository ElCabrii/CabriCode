// oxlint-disable effecttsgo/node-builtin-import -- runs the service worker from its own file.
import * as NodeFS from "node:fs";
import * as NodeVM from "node:vm";

import { setManagedRelaySession } from "@t3tools/client-runtime/relay";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { threadNotificationTag } from "../threadNotifications";
import { createWebPush } from "./cabricodeWebPush";

const ENDPOINT = "https://push.test/1";
/** A browser with a push service, as the page sees them. */
const startBrowser = (permission: NotificationPermission, savedFor: string | null = null) => {
  const stored = new Map(savedFor ? [["cabricode:web-push-account:v1", savedFor]] : []);
  const subscriptionWith = (key: Uint8Array) => ({
    options: { applicationServerKey: key.buffer },
    toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: "p".repeat(87), auth: "a".repeat(22) } }),
    endpoint: ENDPOINT,
    unsubscribe: vi.fn(async () => {
      browser.subscription = null;
      return true;
    }),
  });
  const browser = {
    stored,
    subscription: null as ReturnType<typeof subscriptionWith> | null,
    subscriptionWith,
  };
  const registration = {
    pushManager: {
      getSubscription: async () => browser.subscription,
      subscribe: async () => (browser.subscription = subscriptionWith(new Uint8Array([1, 2, 3]))),
    },
  };
  const Notification = { permission, requestPermission: async () => permission };
  vi.stubGlobal("Notification", Notification);
  vi.stubGlobal("navigator", {
    serviceWorker: {
      register: async () => registration,
      getRegistration: async () => registration,
      ready: Promise.resolve(registration),
      addEventListener: () => {},
    },
  });
  vi.stubGlobal("window", {
    Notification,
    PushManager: {},
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
  });
  return browser;
};

/** The page over a cloud that remembers what it is told. */
const startPage = () => {
  const registry = AtomRegistry.make();
  const cloud = {
    readPublicKey: async () => "AQID",
    subscribe: vi.fn(async () => {}),
    unsubscribe: vi.fn(async () => {}),
  };
  const webPush = createWebPush(registry, cloud);
  return {
    ...webPush,
    cloud,
    isOn: () => registry.get(webPush.enabledAtom),
    signedInAs: (accountId: string) =>
      setManagedRelaySession(registry, { accountId, readClerkToken: async () => accountId }),
  };
};
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("push in this browser", () => {
  const sent = { endpoint: ENDPOINT, p256dh: "p".repeat(87), auth: "a".repeat(22) };

  it("is on once the browser allows it, and off at the cloud and here when it is turned off", async () => {
    const browser = startBrowser("granted");
    const page = startPage();
    page.signedInAs("ada");
    expect(await page.enable("ada")).toBe("on");
    expect(page.isOn()).toBe(true);
    expect(page.cloud.subscribe.mock.calls).toEqual([[sent]]);
    await page.disable();
    expect(page.isOn()).toBe(false);
    expect(browser.subscription).toBeNull();
    expect(page.cloud.unsubscribe.mock.calls).toEqual([[ENDPOINT]]);
  });

  it("stays off without permission", async () => {
    startBrowser("denied");
    const page = startPage();
    page.signedInAs("ada");
    expect(await page.enable("ada")).toBe("denied");
    expect(page.isOn()).toBe(false);
    expect(page.cloud.subscribe).not.toHaveBeenCalled();
  });

  it("is renewed at the next start, also for a cloud with a new key, but never for someone else", async () => {
    const browser = startBrowser("granted", "ada");
    const old = browser.subscriptionWith(new Uint8Array([9]));
    browser.subscription = old;
    const page = startPage();
    page.start(() => {});
    page.signedInAs("ada");
    await vi.waitFor(() => expect(page.cloud.subscribe.mock.calls).toEqual([[sent]]));
    expect(old.unsubscribe).toHaveBeenCalledOnce();
    expect(page.isOn()).toBe(true);

    page.signedInAs("ben");
    await vi.waitFor(() => expect(browser.subscription).toBeNull());
    expect(page.isOn()).toBe(false);
    expect(browser.stored.size).toBe(0);
    expect(page.cloud.subscribe).toHaveBeenCalledOnce();
  });
});

describe("the service worker", () => {
  const file = new URL("../../public/cabricode-push-sw.js", import.meta.url);
  const start = (windows: ReadonlyArray<{ focused: boolean }>, userAgent = "Firefox") => {
    const listeners = new Map<string, (event: object) => void>();
    const registration = { showNotification: vi.fn(async () => {}) };
    const clients = { matchAll: async () => windows, openWindow: vi.fn(async () => {}) };
    const self = {
      addEventListener: (type: string, listener: (event: object) => void) =>
        void listeners.set(type, listener),
      registration,
      clients,
      navigator: { userAgent },
    };
    NodeVM.runInNewContext(NodeFS.readFileSync(file, "utf8"), { self });
    const dispatch = async (type: string, event: object) => {
      let work: Promise<unknown> | undefined;
      listeners.get(type)!({ ...event, waitUntil: (next: Promise<unknown>) => void (work = next) });
      await work;
    };
    return { registration, clients, dispatch };
  };
  const ids = { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("t-1") };
  const pushed = (thread: object | null) => ({
    data: {
      json: () => ({ id: "n-1", title: "Title", body: "Body", path: "/threads/env-1/t-1", thread }),
    },
  });

  it("replaces what an open tab showed of the same thread, and stays quiet under someone's eyes", async () => {
    const closed = start([]);
    await closed.dispatch("push", pushed(ids));
    expect(closed.registration.showNotification).toHaveBeenCalledWith(
      "Title",
      expect.objectContaining({ tag: threadNotificationTag(ids.environmentId, ids.threadId) }),
    );
    const looking = start([{ focused: true }]);
    await looking.dispatch("push", pushed(ids));
    expect(looking.registration.showNotification).not.toHaveBeenCalled();
    await looking.dispatch("push", pushed(null));
    expect(looking.registration.showNotification).toHaveBeenCalledWith(
      "Title",
      expect.objectContaining({ tag: "n-1" }),
    );
    const safari = start([{ focused: true }], "Version/18.0 Safari/605.1.15");
    await safari.dispatch("push", pushed(ids));
    expect(safari.registration.showNotification).toHaveBeenCalledOnce();
  });

  it("opens what was clicked in the window there is, or in a new one", async () => {
    const notification = { close: vi.fn(), data: { path: "/cabricode/handoffs" } };
    const window = { focused: false, postMessage: vi.fn(), focus: vi.fn(async () => {}) };
    const running = start([window]);
    await running.dispatch("notificationclick", { notification });
    expect(window.postMessage).toHaveBeenCalledWith({
      type: "cabricode:open",
      path: "/cabricode/handoffs",
    });
    expect(window.focus).toHaveBeenCalledOnce();
    expect(running.clients.openWindow).not.toHaveBeenCalled();
    const closed = start([]);
    await closed.dispatch("notificationclick", { notification });
    expect(closed.clients.openWindow).toHaveBeenCalledWith("/cabricode/handoffs");
  });
});
