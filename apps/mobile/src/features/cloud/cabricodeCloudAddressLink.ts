import { readCloudAddressLink } from "@t3tools/shared/cabricodeCloudAddress";

import { whenRootNavigationReady } from "../../lib/rootNavigation";
import { appAtomRegistry } from "../../state/atom-registry";
import { openAccount } from "../layout/account-presentation";
import { offeredCloudAddressAtom } from "./cabricodeCloudAddress";

/** Takes `cabricode://connect?cloud=…`, given as the path navigation reads from it. */
export function takeCloudAddressLink(path: string): boolean {
  const relayUrl = readCloudAddressLink(`cabricode://${path.replace(/^\/+/, "")}`);
  if (relayUrl === null) return false;
  appAtomRegistry.set(offeredCloudAddressAtom, relayUrl);
  whenRootNavigationReady(openAccount);
  return true;
}
