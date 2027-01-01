import { createSandboxAtoms } from "@t3tools/client-runtime/state/cabricodeSandboxes";
import * as Atom from "effect/reactivity/Atom";

import * as Runtime from "../../lib/runtime";
import { resolveCloudPublicConfig } from "./publicConfig";

export const cabricodeSandboxes = createSandboxAtoms(Atom.runtime(Runtime.layer), {
  label: "mobile:cabricode",
  relayUrl: () => resolveCloudPublicConfig().relay.url ?? "",
});
