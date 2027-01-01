import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  CabriCodeDispatchCompleteInput,
  CabriCodeDispatchReportInput,
} from "@t3tools/contracts/cabricodeCloud";
import { and, eq, sql } from "drizzle-orm";

import { type AuditHeaders, publishIssueEvent, recordAudit } from "../auth/audit.ts";
import type { CloudDatabase } from "../db.ts";
import { user } from "../persistence/auth-schema.ts";
import { issueComments, issueDispatches, issues, issueThreadLinks } from "../persistence/schema.ts";
import { ON_MACHINE } from "./dispatches.ts";

/** What the machine says, whether it follows its work or only says that it began. */
type Report = CabriCodeDispatchReportInput | CabriCodeDispatchCompleteInput;

/** The one comment about a run, as it reads now. */
const describeRun = (
  label: string,
  report: {
    readonly status: Report["status"];
    readonly errorMessage: string | null;
    readonly resultText: string | null;
    readonly pullRequestUrls: ReadonlyArray<string>;
  },
) => {
  const { status, errorMessage, resultText, pullRequestUrls } = report;
  const headline = {
    completed: `An agent on ${label} took up this issue.`,
    running: `An agent on ${label} took up this issue.`,
    waiting: `An agent on ${label} took up this issue and waits for a person to answer it there.`,
    finished: `An agent on ${label} finished its work on this issue.`,
    failed: `An agent on ${label} could not finish this issue${errorMessage === null ? "." : `: ${errorMessage}`}`,
  }[status];
  return [
    headline,
    ...(resultText === null ? [] : [resultText]),
    ...(pullRequestUrls.length === 0
      ? []
      : [`Pull requests:\n${pullRequestUrls.map((url) => `- ${url}`).join("\n")}`]),
  ].join("\n\n");
};

/**
 * Takes what a machine says about one run: the thread is linked to the issue, and the issue's one
 * comment about the run says how it goes. Null when the run has ended, so there is nothing to say.
 */
export const applyReport = async (
  tx: CloudDatabase,
  {
    machine,
    dispatchId,
    issue,
    issueKey,
  }: {
    readonly machine: {
      readonly label: string;
      readonly environmentId: EnvironmentId;
      readonly ownerUserId: string;
    };
    readonly dispatchId: string;
    readonly issue: Pick<typeof issues.$inferSelect, "id" | "orgId">;
    readonly issueKey: string;
  },
  input: Report,
  headers: AuditHeaders,
) => {
  const { environmentId, ownerUserId } = machine;
  await tx.select({ id: user.id }).from(user).where(eq(user.id, ownerUserId)).for("key share");
  await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issue.id)).for("update");
  const isThisRun = eq(issueDispatches.id, dispatchId);
  const [row] = await tx.select().from(issueDispatches).where(isThisRun).for("update");
  // A `lost` run comes back with its machine.
  if (!row || ![...ON_MACHINE, "lost"].includes(row.status)) return null;

  const threadId = input.threadId ?? row.threadId;
  const next = {
    status: input.status,
    threadId,
    errorMessage: input.status === "failed" ? (input.errorMessage ?? null) : null,
    resultText: ("resultText" in input && input.resultText) || null,
    pullRequestUrls: ("pullRequestUrls" in input && input.pullRequestUrls) || row.pullRequestUrls,
  };
  const ends = input.status !== "running" && input.status !== "waiting";
  const isNews =
    next.status !== row.status ||
    next.threadId !== row.threadId ||
    next.resultText !== row.resultText ||
    next.pullRequestUrls.join("\n") !== row.pullRequestUrls.join("\n");
  const isLinked = threadId !== null && threadId !== row.threadId;
  if (isLinked) {
    await tx
      .insert(issueThreadLinks)
      .values({
        issueId: issue.id,
        orgId: issue.orgId,
        environmentId,
        threadId,
        canonicalRepoKey: input.canonicalRepoKey ?? null,
        source: "agent",
        linkedByUserId: ownerUserId,
      })
      .onConflictDoNothing();
  }
  // Of the tracker's events none stands for this, and clients refuse one they do not know.
  const body = describeRun(machine.label, next);
  let { commentId } = row;
  if (commentId !== null) {
    await tx
      .update(issueComments)
      .set({ body, updatedAt: sql`now()` })
      .where(and(eq(issueComments.id, commentId), sql`${issueComments.body} <> ${body}`));
  } else if (row.threadId === null && (threadId !== null || ends)) {
    // Only the first time: someone who deletes the comment does not get it back.
    const [comment] = await tx
      .insert(issueComments)
      .values({ issueId: issue.id, authorUserId: ownerUserId, body })
      .returning({ id: issueComments.id });
    commentId = comment!.id;
  }
  const [saved] = await tx
    .update(issueDispatches)
    .set({
      ...next,
      commentId,
      lastReportedAt: sql`now()`,
      completedAt: ends ? sql`now()` : null,
      ...(isNews && { updatedAt: sql`now()` }),
    })
    .where(isThisRun)
    .returning();
  if (isNews) {
    await tx
      .update(issues)
      .set({ updatedAt: sql`now()` })
      .where(eq(issues.id, issue.id));
  }
  const told = { dispatchId, environmentId, threadId, ruleId: row.ruleId };
  if (ends) {
    await recordAudit(tx, {
      action: `issue.dispatch_${input.status}`,
      orgId: issue.orgId,
      actorUserId: ownerUserId,
      targetType: "issue",
      targetId: issueKey,
      metadata: { ...told, pullRequestUrls: next.pullRequestUrls },
      headers,
    });
  } else if (input.status === "waiting" && row.status !== "waiting") {
    await publishIssueEvent(tx, {
      action: "issue.dispatch_waiting",
      orgId: issue.orgId,
      actorUserId: ownerUserId,
      issueKey,
      metadata: told,
    });
  }
  // NOTIFY: `saved.status` is news for `saved.requestedByUserId` and for the issue's people when it
  // is `waiting`, `finished` or `failed`, and `isNews`.
  return { row: saved!, isNews, isLinked };
};
