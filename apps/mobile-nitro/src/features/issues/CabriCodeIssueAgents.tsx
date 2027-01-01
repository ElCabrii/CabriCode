import { useAtomValue } from "@effect/atom-react";
import {
  type IssueRunTone,
  issueRunView,
} from "@t3tools/client-runtime/state/cabricodeIssueAutomation";
import { sharedThreadErrorMessage } from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  CabriCodeIssueAutomation,
  CabriCodeIssueRun,
} from "@t3tools/contracts/cabricodeCloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import {
  deleteIssue,
  deleteIssueComment,
  handToAgent,
  issueAutomationAtom,
} from "../../cloud/cabricodeIssueAutomation.ts";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { confirmAlert, showAlert } from "../../ui/uikit.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";

/** Null for an issue of another tracker or cloud, and while nobody is signed in. */
export const useIssueAutomation = (issueUrl: string): CabriCodeIssueAutomation | null =>
  AsyncResult.getOrElse(useAtomValue(issueAutomationAtom(issueUrl)), () => null);

const toneColor = (theme: Theme, tone: IssueRunTone) =>
  ({
    busy: theme.foreground,
    attention: theme.warningForeground,
    done: theme.online,
    failed: theme.danger,
    muted: theme.secondary,
  })[tone];

/** Says so when it did not work, and answers whether it did. */
const settled = (title: string, result: AtomCommandResult<unknown, unknown>) => {
  if (result._tag !== "Failure") return true;
  if (!isAtomCommandInterrupted(result)) {
    void showAlert(title, sharedThreadErrorMessage(squashAtomCommandFailure(result), mNow));
  }
  return false;
};

/** apps/mobile's CabriCodeIssueAgents: who took up the issue, and the way to send another. */
export function CabriCodeIssueAgents(props: { readonly issueUrl: string }) {
  const m = useMessages();
  const theme = useTheme();
  const automation = useIssueAutomation(props.issueUrl);
  if (automation === null) return null;
  const { runs, rules } = automation;
  if (runs.length === 0 && rules.length === 0) return null;
  return (
    <View layout={{ gap: 8, paddingBottom: 20 }}>
      <Text fontSize={16} fontWeight="semibold" color={theme.foreground}>
        {m(msg("Agents"))}
      </Text>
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
  const m = useMessages();
  const theme = useTheme();
  const [busy, setBusy] = useState(false);
  const label = m(msg("Hand to an agent"));
  const start = async (ruleId: string) => {
    setBusy(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      handToAgent,
      { issueUrl: props.issueUrl, ruleId },
      { reportFailure: false },
    );
    setBusy(false);
    settled(mNow(msg("Could not hand the issue to an agent")), result);
  };
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "flex-start",
        gap: 6,
        minHeight: 44,
      }}
    >
      <Text fontSize={14} fontWeight="medium" color={busy ? theme.tertiary : theme.primaryText}>
        {label}
      </Text>
      <Icon name="chevron.down" size={9} color={theme.iconMuted} />
      {busy ? null : (
        <MenuOverlay
          accessibilityTitle={label}
          items={props.rules.map((rule) => ({
            id: rule.id,
            title: rule.name,
            subtitle: rule.acceptsDispatches
              ? rule.environmentLabel
              : m(msg`${{ machine: rule.environmentLabel }} does not take up issues`),
            group: label,
            on: false,
            disabled: !rule.acceptsDispatches,
          }))}
          onSelect={(ruleId) => void start(ruleId)}
        />
      )}
    </View>
  );
}

function IssueRun({ run }: { readonly run: CabriCodeIssueRun }) {
  const m = useMessages();
  const theme = useTheme();
  const { title, tone, facts, detail } = issueRunView(run, useNowMinuteMs(), m);
  return (
    <View
      layout={{ gap: 4, padding: 12 }}
      style={{ background: theme.groupedCard, cornerRadius: 16 }}
    >
      <Text fontSize={14} fontWeight="medium" color={toneColor(theme, tone)} numberOfLines={0}>
        {title}
      </Text>
      <Text fontSize={11} color={theme.secondary} numberOfLines={0}>
        {facts}
      </Text>
      {detail === null ? null : (
        <Text fontSize={12} color={theme.secondary} numberOfLines={8}>
          {detail}
        </Text>
      )}
      {run.pullRequestUrls.map((url) => (
        <Pressable key={url} onPress={() => openUrl(url)}>
          <Text fontSize={12} fontWeight="medium" color={theme.primaryText} numberOfLines={1}>
            {url.replace(/^https?:\/\//u, "")}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

/** Asks first. Answers whether the issue is gone. */
export async function askDeleteIssue(issueUrl: string, displayKey: string) {
  const confirmed = await confirmAlert({
    title: mNow(msg`Delete ${{ issue: displayKey }}?`),
    message: mNow(
      msg("The issue and its comments are deleted for everyone. This cannot be undone."),
    ),
    confirmTitle: mNow(msg("Delete issue")),
    destructive: true,
  });
  if (!confirmed) return false;
  const result = await runAtomCommand(appAtomRegistry, deleteIssue, issueUrl, {
    reportFailure: false,
  });
  return settled(mNow(msg("Could not delete the issue")), result);
}

/** Asks first. Answers whether the comment is gone. */
export async function askDeleteIssueComment(issueUrl: string, commentId: string) {
  const confirmed = await confirmAlert({
    title: mNow(msg("Delete this comment?")),
    message: mNow(msg("It is deleted for everyone. This cannot be undone.")),
    confirmTitle: mNow(msg("Delete comment")),
    destructive: true,
  });
  if (!confirmed) return false;
  const result = await runAtomCommand(
    appAtomRegistry,
    deleteIssueComment,
    { issueUrl, commentId },
    { reportFailure: false },
  );
  return settled(mNow(msg("Could not delete the comment")), result);
}
