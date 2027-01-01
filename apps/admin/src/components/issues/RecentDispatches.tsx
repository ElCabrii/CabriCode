import type { CabriCodeAdminDispatch } from "@t3tools/contracts/cabricodeAdmin";
import type {
  CabriCodeDispatchStatus,
  CabriCodeDispatchTriggerSource,
} from "@t3tools/contracts/cabricodeCloud";
import { useInfiniteQuery } from "@tanstack/react-query";

import { useAdmin } from "../../lib/admin";
import { callAdmin } from "../../lib/adminApi";
import { dispatchesQuery, type ScopeParams } from "../../lib/queries";
import { ConfirmButton } from "../ConfirmButton";
import { LoadMore } from "../LoadMore";
import { QueryState } from "../QueryState";
import { Timestamp } from "../Timestamp";
import { Badge, type Tone } from "../ui/badge";
import { Cell, EmptyRow, Table } from "../ui/table";
import { AutomationSection } from "./AutomationSection";

const COLUMNS = ["Issue", "Machine", "Started by", "Status", "Result", "Thread", "Created", ""];
const STATUS: Record<CabriCodeDispatchStatus, { readonly label: string; readonly tone: Tone }> = {
  queued: { label: "Queued", tone: "neutral" },
  dispatched: { label: "Starting", tone: "warning" },
  running: { label: "Running", tone: "warning" },
  waiting: { label: "Waits for a person", tone: "warning" },
  completed: { label: "Started", tone: "success" },
  finished: { label: "Finished", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  lost: { label: "Machine went silent", tone: "danger" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  skipped: { label: "Skipped", tone: "neutral" },
};
const SOURCES: Record<CabriCodeDispatchTriggerSource, string> = {
  manual: "A person",
  auto_rule: "A rule",
  chatops: "A webhook",
  schedule: "A schedule",
};

export const cancelDispatch = ({ orgId }: ScopeParams, dispatchId: string) =>
  callAdmin((client) =>
    client.issueDispatchAdmin.cancelDispatch({ params: { orgId, dispatchId } }),
  );

function ThreadLink({ dispatch }: { readonly dispatch: CabriCodeAdminDispatch }) {
  const { webAppUrl } = useAdmin();
  const { environmentId, issueKey, threadId } = dispatch;
  if (threadId === null) return <span className="text-muted-foreground">None</span>;
  const path = [environmentId, threadId].map(encodeURIComponent).join("/");
  return (
    <a
      href={new URL(path, webAppUrl).href}
      target="_blank"
      rel="noreferrer"
      aria-label={`Open the thread of ${issueKey}`}
      className="underline underline-offset-4"
    >
      Open
    </a>
  );
}

/** What came of it, or why nothing did. */
function Outcome({ dispatch }: { readonly dispatch: CabriCodeAdminDispatch }) {
  const { errorMessage, resultText, pullRequestUrls, status } = dispatch;
  const text =
    errorMessage ??
    resultText ??
    (status === "queued" && dispatch.environmentAcceptsDispatches === false
      ? "Its machine takes up no issues. See the rule."
      : null);
  return (
    <div className="flex max-w-80 min-w-40 flex-col gap-1 text-xs text-muted-foreground">
      {text !== null && <p className="line-clamp-4 whitespace-pre-wrap wrap-anywhere">{text}</p>}
      {pullRequestUrls.map((url) => (
        <a
          key={url}
          href={url}
          target="_blank"
          rel="noreferrer"
          className="break-all text-foreground underline underline-offset-4"
        >
          {url.replace(/^https?:\/\//u, "")}
        </a>
      ))}
    </div>
  );
}

export function RecentDispatches({ params }: { readonly params: ScopeParams }) {
  const query = useInfiniteQuery(dispatchesQuery(params));
  return (
    <AutomationSection
      title="Recent dispatches"
      description="The issues of this scope that were handed to an agent, and those a rule skipped, newest first."
    >
      <QueryState query={query}>
        {({ pages }) => {
          const dispatches = pages.flatMap(({ items }) => items);
          return (
            <Table label="Recent dispatches" columns={COLUMNS}>
              {dispatches.length === 0 && (
                <EmptyRow columns={COLUMNS.length}>No issue was handed to an agent yet.</EmptyRow>
              )}
              {dispatches.map((dispatch) => (
                <tr key={dispatch.id}>
                  <Cell className="font-mono text-xs whitespace-nowrap">{dispatch.issueKey}</Cell>
                  <Cell className="wrap-anywhere">
                    {dispatch.environmentLabel ?? (
                      <span className="text-muted-foreground">Unlinked</span>
                    )}
                  </Cell>
                  <Cell>
                    <div className="whitespace-nowrap">{SOURCES[dispatch.triggerSource]}</div>
                    {dispatch.ruleName !== null && (
                      <div className="text-xs wrap-anywhere text-muted-foreground">
                        {dispatch.ruleName}
                      </div>
                    )}
                  </Cell>
                  <Cell>
                    <Badge tone={STATUS[dispatch.status].tone} dot>
                      {STATUS[dispatch.status].label}
                    </Badge>
                  </Cell>
                  <Cell>
                    <Outcome dispatch={dispatch} />
                  </Cell>
                  <Cell>
                    <ThreadLink dispatch={dispatch} />
                  </Cell>
                  <Cell className="text-muted-foreground">
                    <Timestamp value={dispatch.createdAt} />
                  </Cell>
                  <Cell className="text-right">
                    {dispatch.status === "queued" && (
                      <ConfirmButton
                        label="Cancel dispatch"
                        accessibleLabel={`Cancel the dispatch of ${dispatch.issueKey}`}
                        variant="danger"
                        title={`Cancel the dispatch of ${dispatch.issueKey}?`}
                        description="No agent starts on it. The issue stays as it is."
                        successMessage="Dispatch cancelled"
                        onConfirm={() => cancelDispatch(params, dispatch.id)}
                      />
                    )}
                  </Cell>
                </tr>
              ))}
            </Table>
          );
        }}
      </QueryState>
      <LoadMore query={query} />
    </AutomationSection>
  );
}
