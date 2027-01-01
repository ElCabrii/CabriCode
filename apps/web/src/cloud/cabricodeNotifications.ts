import { createNotificationAtoms } from "@t3tools/client-runtime/state/cabricodeNotifications";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { isElectron } from "../env";
import { isHostedStaticApp } from "../hostedPairing";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { cloudHttpAtomRuntime, cloudRelayUrl, runAccountCommand } from "./cabricodeAccount";
import { createWebPush } from "./cabricodeWebPush";
import { hasCloudPublicConfig } from "./publicConfig";

export const cabricodeNotifications = createNotificationAtoms(cloudHttpAtomRuntime, {
  label: "cabricode",
  relayUrl: cloudRelayUrl,
});

/**
 * The desktop app shows alerts itself as long as it runs. A server's own page has an address that
 * changes, so a browser would keep dead subscriptions of it.
 */
export const offersWebPush = () => !isElectron && hasCloudPublicConfig() && isHostedStaticApp();

export const webPush = createWebPush(appAtomRegistry, {
  readPublicKey: async () =>
    (
      await Effect.runPromise(
        // It may still hold the refusal from before someone signed in.
        AtomRegistry.getResult(appAtomRegistry, cabricodeNotifications.settingsAtom, {
          suspendOnWaiting: true,
        }),
      )
    ).webPushPublicKey,
  subscribe: (subscription) =>
    runAccountCommand(cabricodeNotifications.subscribeWebPush, subscription),
  unsubscribe: (endpoint) => runAccountCommand(cabricodeNotifications.unsubscribeWebPush, endpoint),
});
