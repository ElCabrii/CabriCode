import {
  createNotificationAtoms,
  reachesPhoneBuild,
} from "@t3tools/client-runtime/state/cabricodeNotifications";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import Constants from "expo-constants";
import { Platform } from "react-native";

import * as Runtime from "../../lib/runtime";
import { resolveCloudPublicConfig } from "./publicConfig";

export const cabricodeNotifications = createNotificationAtoms(Atom.runtime(Runtime.layer), {
  label: "mobile:cabricode",
  relayUrl: () => resolveCloudPublicConfig().relay.url ?? "",
});

/** The bundle or package name that this build registers its push token for. */
export const appBuildId = () =>
  Platform.OS === "android"
    ? Constants.expoConfig?.android?.package?.trim()
    : Constants.expoConfig?.ios?.bundleIdentifier?.trim();

/** Whether the cloud can push to this app. Null until it said so. */
export const reachesThisAppAtom = Atom.make((get) => {
  const settings = AsyncResult.getOrElse(get(cabricodeNotifications.settingsAtom), () => null);
  return (
    settings &&
    reachesPhoneBuild(settings, {
      platform: Platform.OS === "android" ? "android" : "ios",
      id: appBuildId() ?? "",
    })
  );
}).pipe(Atom.withLabel("mobile:cabricode:reaches-this-app"));
