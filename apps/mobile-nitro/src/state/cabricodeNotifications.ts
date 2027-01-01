import {
  createNotificationAtoms,
  reachesPhoneBuild,
} from "@t3tools/client-runtime/state/cabricodeNotifications";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { RELAY_URL } from "../cloud/config.ts";
import { relayAtomRuntime } from "../connection/runtime.ts";
import { t3Platform } from "../platform/native.ts";

export const cabricodeNotifications = createNotificationAtoms(relayAtomRuntime, {
  label: "nitro:cabricode",
  relayUrl: () => RELAY_URL,
});

/** Whether the cloud can push to this app. Null until it said so. */
export const reachesThisAppAtom = Atom.make((get) => {
  const settings = AsyncResult.getOrElse(get(cabricodeNotifications.settingsAtom), () => null);
  if (settings === null) return null;
  const { apsEnvironment, bundleId } = t3Platform().getAppBuild();
  return reachesPhoneBuild(settings, {
    platform: apsEnvironment === "" ? "android" : "ios",
    id: bundleId,
  });
}).pipe(Atom.withLabel("nitro:cabricode:reaches-this-app"));
