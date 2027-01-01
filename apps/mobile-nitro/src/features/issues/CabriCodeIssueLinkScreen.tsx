import { useAtomValue } from "@effect/atom-react";
import { findLinkedIssue, issueLinkListInput } from "@t3tools/client-runtime/cabricode-issue-link";
import { msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useEffect } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import type { DetailRoutes } from "../../routes.ts";
import { forgeEnvironmentsAtom, formatQueryError, mergedIssueLists } from "../../state/forge.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

/** A notification names an issue only by its key. This finds it and opens it in its own place. */
export function CabriCodeIssueLinkScreen() {
  const theme = useTheme();
  const m = useMessages();
  const { issueKey } = useRoute().params as DetailRoutes["CabriCodeIssueLink"];
  const environmentIds = useAtomValue(forgeEnvironmentsAtom)
    .filter(({ connected, issues }) => connected && issues)
    .map(({ environmentId }) => environmentId);
  const list = useAtomValue(
    mergedIssueLists.atom(
      environmentIds.map((environmentId) => ({
        environmentId,
        input: issueLinkListInput(issueKey),
      })),
    ),
  );
  const found = findLinkedIssue(list.answers, issueKey);

  useEffect(() => {
    if (!found) return;
    const { environmentId, entry } = found;
    openAppLink({
      kind: "issue",
      environmentId,
      projectId: entry.projectId,
      tracker: entry.tracker,
      host: entry.host,
      scope: entry.scope,
      issueKey,
    });
  }, [found, issueKey]);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: issueKey }} />
      <ScrollPage gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        <Text fontSize={16} color={theme.secondary} numberOfLines={0}>
          {found || list.isPending
            ? m(msg("Loading issue"))
            : environmentIds.length === 0
              ? m(msg("Reconnect to load issues."))
              : list.failure === null
                ? m(msg("None of your connected environments has a project for this issue's team."))
                : formatQueryError(list.failure, m)}
        </Text>
      </ScrollPage>
    </View>
  );
}
