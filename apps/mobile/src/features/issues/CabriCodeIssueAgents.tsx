import { useAtomValue } from "@effect/atom-react";
import {
  type IssueRunTone,
  issueRunView,
} from "@t3tools/client-runtime/state/cabricodeIssueAutomation";
import { sharedThreadErrorMessage } from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  CabriCodeIssueAutomation,
  CabriCodeIssueRun,
} from "@t3tools/contracts/cabricodeCloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { useNowMinuteMs } from "../../lib/clock";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  deleteIssue,
  deleteIssueComment,
  handToAgent,
  issueAutomationAtom,
} from "../cloud/cabricodeIssueAutomation";
import { PullRequestSectionHeading } from "../pull-requests/PullRequestSectionHeading";

/** Null for an issue of another tracker or cloud, and while nobody is signed in. */
export const useIssueAutomation = (issueUrl: string): CabriCodeIssueAutomation | null =>
  AsyncResult.getOrElse(useAtomValue(issueAutomationAtom(issueUrl)), () => null);

const TONE: Record<IssueRunTone, string> = {
  busy: "text-foreground",
  attention: "text-warning-foreground",
  done: "text-adaptive-emerald-600-400",
  failed: "text-danger-foreground",
  muted: "text-foreground-muted",
};

/** Says so when it did not work, and answers whether it did. */
function useSettled() {
  const m = useMessages();
  return (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure") return true;
    if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(title, sharedThreadErrorMessage(squashAtomCommandFailure(result), m));
    }
    return false;
  };
}

/** The agents that took up the issue, and the way to send another. */
export function CabriCodeIssueAgents(props: {
  readonly automation: CabriCodeIssueAutomation;
  readonly issueUrl: string;
}) {
  const { runs, rules } = props.automation;
  if (runs.length === 0 && rules.length === 0) return null;
  return (
    <View className="gap-2">
      <PullRequestSectionHeading>
        <T>Agents</T>
      </PullRequestSectionHeading>
      {runs.map((run) => (
        <IssueRun key={run.id} run={run} />
      ))}
      {rules.length === 0 ? null : <HandToAgent rules={rules} issueUrl={props.issueUrl} />}
    </View>
  );
}

function HandToAgent(props: {
  readonly rules: CabriCodeIssueAutomation["rules"];
  readonly issueUrl: string;
}) {
  const gt = useGT();
  const hand = useAtomCommand(handToAgent, { reportFailure: false });
  const settled = useSettled();
  const [busy, setBusy] = useState(false);
  const start = async (ruleId: string) => {
    setBusy(true);
    const result = await hand({ issueUrl: props.issueUrl, ruleId });
    setBusy(false);
    settled(gt`Could not hand the issue to an agent`, result);
  };
  return (
    // As wide as the trigger: iOS anchors the menu to this view, not to the text inside it.
    <View className="self-start">
      <Menu
        title={gt`Hand to an agent`}
        actions={props.rules.map((rule) => ({
          id: rule.id,
          title: rule.name,
          subtitle: rule.acceptsDispatches
            ? rule.environmentLabel
            : gt`${{ machine: rule.environmentLabel }} does not take up issues`,
          attributes: { disabled: !rule.acceptsDispatches },
        }))}
        onPressAction={({ nativeEvent }) => void start(nativeEvent.event)}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Hand to an agent`}
          disabled={busy}
          className={`min-h-11 flex-row items-center gap-1.5 active:opacity-70 ${busy ? "opacity-50" : ""}`}
        >
          <Text className="text-sm font-t3-medium text-primary-text">
            <T>Hand to an agent</T>
          </Text>
          <SymbolView name="chevron.down" size={9} tintColorClassName="accent-icon-muted" />
        </Pressable>
      </Menu>
    </View>
  );
}

function IssueRun({ run }: { readonly run: CabriCodeIssueRun }) {
  const m = useMessages();
  const { title, tone, facts, detail } = issueRunView(run, useNowMinuteMs(), m);
  return (
    <View className="gap-1 rounded-2xl bg-grouped-card p-3">
      <Text className={`text-sm font-t3-medium ${TONE[tone]}`}>{title}</Text>
      <Text className="text-2xs text-foreground-muted">{facts}</Text>
      {detail === null ? null : (
        <Text selectable className="text-xs text-foreground-muted" numberOfLines={8}>
          {detail}
        </Text>
      )}
      {run.pullRequestUrls.map((url) => (
        <Text
          key={url}
          accessibilityRole="link"
          className="text-xs font-t3-medium text-primary-text"
          numberOfLines={1}
          onPress={() => void tryOpenExternalUrl(url)}
        >
          {url.replace(/^https?:\/\//u, "")}
        </Text>
      ))}
    </View>
  );
}

/** Asks first, then deletes the issue or one comment on it. */
export function useDeleteFromIssue(issueUrl: string) {
  const gt = useGT();
  const removeIssue = useAtomCommand(deleteIssue, { reportFailure: false });
  const removeComment = useAtomCommand(deleteIssueComment, { reportFailure: false });
  const settled = useSettled();
  return {
    askDeleteIssue: (displayKey: string, onDeleted: () => void) =>
      Dialog.confirm({
        title: gt`Delete ${{ issue: displayKey }}?`,
        message: gt`The issue and its comments are deleted for everyone. This cannot be undone.`,
        confirmText: gt`Delete issue`,
        destructive: true,
        onConfirm: () =>
          void removeIssue(issueUrl).then((result) => {
            if (settled(gt`Could not delete the issue`, result)) onDeleted();
          }),
      }),
    askDeleteComment: (commentId: string, onDeleted: () => void) =>
      Dialog.confirm({
        title: gt`Delete this comment?`,
        message: gt`It is deleted for everyone. This cannot be undone.`,
        confirmText: gt`Delete comment`,
        destructive: true,
        onConfirm: () =>
          void removeComment({ issueUrl, commentId }).then((result) => {
            if (settled(gt`Could not delete the comment`, result)) onDeleted();
          }),
      }),
  };
}
