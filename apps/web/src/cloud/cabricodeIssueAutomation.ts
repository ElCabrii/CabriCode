import { createIssueAutomationAtoms } from "@t3tools/client-runtime/state/cabricodeIssueAutomation";

import { cloudHttpAtomRuntime, cloudRelayUrl } from "./cabricodeAccount";
import { hasCloudPublicConfig } from "./publicConfig";

export const {
  automationAtom: issueAutomationAtom,
  handToAgent,
  deleteIssue,
  deleteComment: deleteIssueComment,
} = createIssueAutomationAtoms(cloudHttpAtomRuntime, {
  label: "cabricode",
  relayUrl: () => (hasCloudPublicConfig() ? cloudRelayUrl() : ""),
});
