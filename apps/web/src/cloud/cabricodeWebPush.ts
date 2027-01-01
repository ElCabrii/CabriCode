import { type ManagedRelaySession, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import type { CabriCodeWebPushSubscription } from "@t3tools/contracts/cabricodeNotifications";
import { isCabriCodePath } from "@t3tools/shared/cabricodeNotificationPaths";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

/** An iPhone has it only for apps that were added to its Home Screen. */
export const supportsWebPush = () =>
  "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

// The account that turned push on here. Another one that signs in must not inherit it.
const STORAGE_KEY = "cabricode:web-push-account:v1";
const readAccount = () => {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
};

/** This browser's push subscription: made on a click, renewed at each start, ended on sign-out. */
export function createWebPush(
  registry: AtomRegistry.AtomRegistry,
  cloud: {
    readonly readPublicKey: () => Promise<string>;
    readonly subscribe: (subscription: CabriCodeWebPushSubscription) => Promise<unknown>;
    readonly unsubscribe: (endpoint: string) => Promise<unknown>;
  },
) {
  const accountAtom = Atom.make<string | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel("cabricode:web-push-account"),
  );
  const storeAccount = (accountId: string | null) => {
    registry.set(accountAtom, accountId);
    try {
      if (accountId === null) window.localStorage.removeItem(STORAGE_KEY);
      else window.localStorage.setItem(STORAGE_KEY, accountId);
    } catch {
      // Then it lasts as long as the page.
    }
  };

  /** Subscribes this browser with the cloud's key, or tells the cloud again that it still is. */
  const subscribe = async () => {
    const publicKey = await cloud.readPublicKey();
    await navigator.serviceWorker.register("/cabricode-push-sw.js");
    const { pushManager } = await navigator.serviceWorker.ready;
    let subscription = await pushManager.getSubscription();
    const key = subscription?.options.applicationServerKey;
    // A cloud that was set up anew has another key, and a browser keeps one subscription at a time.
    if (key && Base64Url.encode(new Uint8Array(key)) !== publicKey) {
      await subscription?.unsubscribe();
      subscription = null;
    }
    subscription ??= await pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: publicKey,
    });
    const { endpoint, keys } = subscription.toJSON();
    await cloud.subscribe({
      endpoint: endpoint ?? "",
      p256dh: keys?.p256dh ?? "",
      auth: keys?.auth ?? "",
    });
  };

  /** Ends it in this browser, which also makes its address useless to the cloud. */
  const forget = async (): Promise<string | null> => {
    storeAccount(null);
    if (!supportsWebPush()) return null;
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    await subscription?.unsubscribe();
    return subscription?.endpoint ?? null;
  };

  const followSession = async (session: ManagedRelaySession | null) => {
    const accountId = readAccount();
    if (session === null || accountId === null) return;
    if (session.accountId !== accountId || Notification.permission !== "granted") {
      await forget();
      return;
    }
    registry.set(accountAtom, accountId);
    await subscribe();
  };

  return {
    enabledAtom: Atom.make((get) => {
      const accountId = get(accountAtom);
      return accountId !== null && accountId === get(managedRelaySessionAtom)?.accountId;
    }).pipe(Atom.withLabel("cabricode:web-push-enabled")),

    /** Call it from a click: browsers ignore the question, or refuse it for good, at other times. */
    enable: async (accountId: string): Promise<"on" | "denied"> => {
      if ((await Notification.requestPermission()) !== "granted") return "denied";
      await subscribe();
      storeAccount(accountId);
      return "on";
    },
    disable: async () => {
      const endpoint = await forget();
      // The cloud drops it by itself when the next push to it fails.
      if (endpoint !== null) await cloud.unsubscribe(endpoint).catch(() => {});
    },
    forget,

    /** Keeps the subscription current, and opens what someone clicks. */
    start: (openPath: (path: string) => void) => {
      if (!supportsWebPush()) return;
      navigator.serviceWorker.addEventListener("message", ({ data }) => {
        if (data?.type !== "cabricode:open" || typeof data.path !== "string") return;
        if (isCabriCodePath(data.path) || data.path.startsWith("/threads/")) openPath(data.path);
      });
      registry.subscribe(
        managedRelaySessionAtom,
        // One that could not be renewed still works, or is renewed by the next start.
        (session) => void followSession(session).catch(() => {}),
        { immediate: true },
      );
    },
  };
}
