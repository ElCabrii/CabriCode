import { createIssueAutomationAtoms } from "@t3tools/client-runtime/state/cabricodeIssueAutomation";

import { relayAtomRuntime } from "../connection/runtime.ts";
import { RELAY_URL } from "./config.ts";

export const {
  automationAtom: issueAutomationAtom,
  handToAgent,
  deleteIssue,
  deleteComment: deleteIssueComment,
} = createIssueAutomationAtoms(relayAtomRuntime, {
  label: "nitro:cabricode",
  relayUrl: () => RELAY_URL,
});
