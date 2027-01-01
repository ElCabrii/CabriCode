import { createSandboxAtoms } from "@t3tools/client-runtime/state/cabricodeSandboxes";

import { relayAtomRuntime } from "../connection/runtime.ts";
import { relayUrl } from "./config.ts";

export const cabricodeSandboxes = createSandboxAtoms(relayAtomRuntime, {
  label: "nitro:cabricode",
  relayUrl,
});
