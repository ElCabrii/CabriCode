import { readCloudAddressLink } from "@t3tools/shared/cabricodeCloudAddress";
import * as Atom from "effect/reactivity/Atom";

import { whenRootNavigationReady } from "../../lib/rootNavigation";
import { appAtomRegistry } from "../../state/atom-registry";
import { openAccount } from "../layout/account-presentation";

/** The cloud a link named. The account view asks the person about it; nothing connects before. */
export const offeredCloudAddressAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:offered-cloud-address"),
);

/** Takes `cabricode://connect?cloud=…`, given as the path navigation reads from it. */
export function takeCloudAddressLink(path: string): boolean {
  const relayUrl = readCloudAddressLink(`cabricode://${path.replace(/^\/+/, "")}`);
  if (relayUrl === null) return false;
  appAtomRegistry.set(offeredCloudAddressAtom, relayUrl);
  whenRootNavigationReady(openAccount);
  return true;
}
