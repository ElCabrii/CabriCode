import { createIssueAutomationAtoms } from "@t3tools/client-runtime/state/cabricodeIssueAutomation";
import * as Atom from "effect/reactivity/Atom";

import * as Runtime from "../../lib/runtime";
import { resolveCloudPublicConfig } from "./publicConfig";

export const {
  automationAtom: issueAutomationAtom,
  handToAgent,
  deleteIssue,
  deleteComment: deleteIssueComment,
} = createIssueAutomationAtoms(Atom.runtime(Runtime.layer), {
  label: "mobile:cabricode",
  relayUrl: () => resolveCloudPublicConfig().relay.url ?? "",
});
