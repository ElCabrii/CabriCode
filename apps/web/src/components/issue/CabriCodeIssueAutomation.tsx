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
import { T, useGT, useMessages } from "gt-react";
import { BotIcon, ChevronDownIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import type { useOpenLink } from "~/browser/useOpenLink";
import {
  deleteIssue,
  deleteIssueComment,
  handToAgent,
  issueAutomationAtom,
} from "~/cloud/cabricodeIssueAutomation";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { PullRequestSection } from "../pullRequest/PullRequestSummaryTab";
import { Button, InlineButton } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";

type OpenLink = ReturnType<typeof useOpenLink>;

/** Null for an issue of another tracker or cloud, and while nobody is signed in. */
export const useIssueAutomation = (issueUrl: string): CabriCodeIssueAutomation | null =>
  AsyncResult.getOrElse(useAtomValue(issueAutomationAtom(issueUrl)), () => null);

/** Says so when it did not work, and answers whether it did. */
function useSettled() {
  const m = useMessages();
  return (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure") return true;
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title,
        description: sharedThreadErrorMessage(squashAtomCommandFailure(result), m),
      });
    }
    return false;
  };
}

const TONE: Record<IssueRunTone, string> = {
  busy: "bg-primary",
  attention: "bg-warning",
  done: "bg-success",
  failed: "bg-destructive",
  muted: "bg-muted-foreground",
};

/** The agents that took up the issue, and the way to send another. */
export function CabriCodeIssueAgents({
  automation,
  issueUrl,
  openKey,
  openLink,
}: {
  readonly automation: CabriCodeIssueAutomation;
  readonly issueUrl: string;
  readonly openKey: string;
  readonly openLink: OpenLink;
}) {
  const gt = useGT();
  if (automation.runs.length === 0 && automation.rules.length === 0) return null;
  return (
    <PullRequestSection
      openKey={openKey}
      title={gt`Agents`}
      actions={<HandToAgent rules={automation.rules} issueUrl={issueUrl} />}
    >
      {automation.runs.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No agent has worked on this issue yet.</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {automation.runs.map((run) => (
            <IssueRun key={run.id} run={run} openLink={openLink} />
          ))}
        </ul>
      )}
    </PullRequestSection>
  );
}

function HandToAgent({
  rules,
  issueUrl,
}: {
  readonly rules: CabriCodeIssueAutomation["rules"];
  readonly issueUrl: string;
}) {
  const gt = useGT();
  const hand = useAtomCommand(handToAgent, { reportFailure: false });
  const settled = useSettled();
  const [busy, setBusy] = useState(false);
  if (rules.length === 0) return null;
  const start = async (ruleId: string) => {
    setBusy(true);
    const result = await hand({ issueUrl, ruleId });
    setBusy(false);
    settled(gt`Could not hand the issue to an agent`, result);
  };
  return (
    <Menu>
      <MenuTrigger render={<Button size="xs" variant="outline" disabled={busy} />}>
        <BotIcon aria-hidden className="size-3.5" />
        <T>Hand to an agent</T>
        <ChevronDownIcon aria-hidden className="size-3" />
      </MenuTrigger>
      <MenuPopup align="end">
        {rules.map((rule) => (
          <MenuItem
            key={rule.id}
            disabled={!rule.acceptsDispatches}
            onClick={() => void start(rule.id)}
          >
            <span className="min-w-0">
              <span className="block truncate" dir={textDirection(rule.name)}>
                {rule.name}
              </span>
              <span className="block text-2xs text-muted-foreground">
                {rule.acceptsDispatches
                  ? rule.environmentLabel
                  : gt`${{ machine: rule.environmentLabel }} does not take up issues`}
              </span>
            </span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

function IssueRun({
  run,
  openLink,
}: {
  readonly run: CabriCodeIssueRun;
  readonly openLink: OpenLink;
}) {
  const m = useMessages();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const { title, tone, facts, detail } = issueRunView(run, now, m);
  return (
    <li className="flex gap-2">
      <span aria-hidden className={cn("mt-1.5 size-2 shrink-0 rounded-full", TONE[tone])} />
      <div className="min-w-0 flex-1">
        <p className="text-sm">{title}</p>
        <p className="text-2xs text-muted-foreground wrap-anywhere">{facts}</p>
        {detail === null ? null : (
          <p
            dir={textDirection(detail)}
            className="mt-1 line-clamp-6 whitespace-pre-wrap text-xs text-muted-foreground wrap-anywhere"
          >
            {detail}
          </p>
        )}
        {run.pullRequestUrls.map((url) => (
          <InlineButton
            key={url}
            tone="muted"
            className="mt-1 block max-w-full truncate text-start text-xs"
            render={<a href={url} target="_blank" rel="noopener noreferrer" />}
            onClick={(event) => {
              event.preventDefault();
              void openLink(url, { event }).catch(console.error);
            }}
          >
            {url.replace(/^https?:\/\//u, "")}
          </InlineButton>
        ))}
      </div>
    </li>
  );
}

const confirmDelete = async (text: string) =>
  (await readLocalApi()?.dialogs.confirm(text, { variant: "destructive" })) === true;

export function DeleteIssueButton({
  issueUrl,
  displayKey,
  onDeleted,
}: {
  readonly issueUrl: string;
  readonly displayKey: string;
  readonly onDeleted: () => void;
}) {
  const gt = useGT();
  const remove = useAtomCommand(deleteIssue, { reportFailure: false });
  const settled = useSettled();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="icon-xs"
      variant="ghost"
      aria-label={gt`Delete issue`}
      disabled={busy}
      onClick={async () => {
        const question = gt`Delete ${{ issue: displayKey }} with its comments? This cannot be undone.`;
        if (!(await confirmDelete(question))) return;
        setBusy(true);
        const result = await remove(issueUrl);
        setBusy(false);
        if (settled(gt`Could not delete the issue`, result)) onDeleted();
      }}
    >
      <Trash2Icon className="size-3.5" />
    </Button>
  );
}

export function DeleteIssueCommentButton({
  issueUrl,
  commentId,
  onDeleted,
}: {
  readonly issueUrl: string;
  readonly commentId: string;
  readonly onDeleted: () => void;
}) {
  const gt = useGT();
  const remove = useAtomCommand(deleteIssueComment, { reportFailure: false });
  const settled = useSettled();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="icon-xs"
      variant="ghost-muted"
      className="ms-auto"
      aria-label={gt`Delete comment`}
      disabled={busy}
      onClick={async () => {
        if (!(await confirmDelete(gt`Delete this comment? This cannot be undone.`))) return;
        setBusy(true);
        const result = await remove({ issueUrl, commentId });
        setBusy(false);
        if (settled(gt`Could not delete the comment`, result)) onDeleted();
      }}
    >
      <Trash2Icon className="size-3.5" />
    </Button>
  );
}
