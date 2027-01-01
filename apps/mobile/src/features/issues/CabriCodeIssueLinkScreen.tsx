import { useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
import { findLinkedIssue, issueLinkListInput } from "@t3tools/client-runtime/cabricode-issue-link";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react-native";
import { useEffect } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { useIssueList } from "../../state/issues";
import { connectedEnvironmentIdsAtom, environmentPresentations } from "../../state/presentation";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { PullRequestSheetContent } from "../pull-requests/PullRequestSheetContent";

const issueEnvironmentIdsAtom = Atom.make((get) => {
  const configs = get(environmentPresentations.serverConfigsAtom);
  return get(connectedEnvironmentIdsAtom).filter(
    (environmentId) => configs.get(environmentId)?.environment.capabilities.issues === true,
  );
}).pipe(Atom.withLabel("mobile:cabricode:issue-environments"));

/** A notification names an issue only by its key. This finds it and opens it in its own place. */
export function CabriCodeIssueLinkScreen({
  route,
}: StaticScreenProps<{ readonly issueKey: string }>) {
  const gt = useGT();
  const { issueKey } = route.params;
  const selectDetail = useSelectWorkspaceDetail();
  const environmentIds = useAtomValue(issueEnvironmentIdsAtom);
  const list = useIssueList(
    environmentIds.map((environmentId) => ({ environmentId, input: issueLinkListInput(issueKey) })),
  );
  const found = findLinkedIssue(list.answers, issueKey);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- navigation follows an answer that arrives later
  useEffect(() => {
    if (!found) return;
    const { environmentId, entry } = found;
    selectDetail({
      name: "Issue",
      params: {
        environmentId,
        projectId: entry.projectId,
        tracker: entry.tracker,
        host: entry.host,
        scope: entry.scope,
        issueKey,
        url: entry.url,
      },
    });
  }, [found, issueKey, selectDetail]);

  return (
    <PullRequestSheetContent title={issueKey} subtitle="">
      <Text className="text-base text-foreground-muted">
        {found || list.isPending
          ? gt`Loading issue`
          : environmentIds.length === 0
            ? gt`Reconnect to load issues.`
            : (list.error ??
              gt`None of your connected environments has a project for this issue's team.`)}
      </Text>
    </PullRequestSheetContent>
  );
}
