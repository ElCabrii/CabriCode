// oxlint-disable effecttsgo/node-builtin-import -- random ids inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  CabriCodeDispatchCompleteInput,
  CabriCodeDispatchReportInput,
  CabriCodeIssueKey,
} from "@t3tools/contracts/cabricodeCloud";
import { issuePath } from "@t3tools/shared/cabricodeNotificationPaths";
import { and, asc, eq, inArray, lt, or, sql } from "drizzle-orm";

import { type AuditHeaders, publishIssueEvent, recordAudit } from "../auth/audit.ts";
import type { CloudDatabase } from "../db.ts";
import { enqueueNotification } from "../notifications/enqueue.ts";
import { user } from "../persistence/auth-schema.ts";
import {
  environmentLinks,
  issueAssignees,
  issueComments,
  issueDispatches,
  issues,
  issueScopes,
  issueThreadLinks,
} from "../persistence/schema.ts";
import { machineLabel, ON_MACHINE, STOPPED } from "./dispatches.ts";

/** What the machine says, whether it follows its work or only says that it began. */
type Report = CabriCodeDispatchReportInput | CabriCodeDispatchCompleteInput;

/** The one comment about a run, as it reads now. */
const describeRun = (
  label: string,
  report: {
    readonly status: Report["status"] | "lost";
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
    lost: `An agent on ${label} took up this issue. The machine went silent, so nobody knows how it is going.`,
  }[status];
  return [
    headline,
    ...(resultText === null ? [] : [resultText]),
    ...(pullRequestUrls.length === 0
      ? []
      : [`Pull requests:\n${pullRequestUrls.map((url) => `- ${url}`).join("\n")}`]),
  ].join("\n\n");
};

const RUN_NEWS = {
  waiting: "An agent waits for a person",
  finished: "An agent finished",
  failed: "An agent failed",
  lost: "An agent went silent",
};

/** Tells whoever asked for the run, and the issue's author and assignees. Last in its transaction. */
const notifyRun = async (
  tx: CloudDatabase,
  run: Pick<typeof issueDispatches.$inferSelect, "orgId" | "requestedByUserId">,
  issue: Pick<typeof issues.$inferSelect, "id" | "title" | "authorUserId">,
  issueKey: string,
  status: keyof typeof RUN_NEWS,
  /** Hears the same from the agent's thread. */
  threadOwnerUserId: string | null,
) => {
  const assignees = await tx
    .select({ id: issueAssignees.userId })
    .from(issueAssignees)
    .where(eq(issueAssignees.issueId, issue.id));
  await enqueueNotification(tx, {
    type: "issue_run",
    orgId: run.orgId,
    // A run that waits again is news again. Only a change of status comes here.
    key: NodeCrypto.randomUUID(),
    userIds: [run.requestedByUserId, issue.authorUserId, ...assignees.map(({ id }) => id)].filter(
      (id) => id !== null,
    ),
    actorUserId: threadOwnerUserId,
    title: `${RUN_NEWS[status]} on ${issueKey}`,
    body: issue.title,
    path: issuePath(issueKey),
    subject: { kind: "issue", issueId: issue.id },
  });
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
  const [lockedIssue] = await tx
    .select({ id: issues.id, title: issues.title, authorUserId: issues.authorUserId })
    .from(issues)
    .where(eq(issues.id, issue.id))
    .for("update");
  const isThisRun = eq(issueDispatches.id, dispatchId);
  const [row] = await tx.select().from(issueDispatches).where(isThisRun).for("update");
  // A `lost` run comes back with its machine.
  if (!lockedIssue || !row || ![...ON_MACHINE, "lost"].includes(row.status)) return null;

  const threadId = input.threadId ?? row.threadId;
  // Whoever deletes the comment wants none of what the agent says here, and could not delete more.
  const isSilenced = row.threadId !== null && row.commentId === null;
  const next = {
    status: input.status,
    threadId,
    errorMessage: input.status === "failed" ? (input.errorMessage ?? null) : null,
    resultText: (!isSilenced && "resultText" in input && input.resultText) || null,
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
  const { status } = input;
  if (status !== row.status && status !== "running" && status !== "completed") {
    const isPublished = threadId !== null && "publishesActivity" in input;
    const heardOf = isPublished && input.publishesActivity === true ? ownerUserId : null;
    await notifyRun(tx, row, lockedIssue, issueKey, status, heardOf);
  }
  return { row: saved!, isNews, isLinked };
};

/** How long a machine may say nothing about its work before nobody counts on it. */
const SILENCE = sql`interval '24 hours'`;

/**
 * Ends what no machine will finish, or a rule would wait for it and never run on the issue again,
 * and answers on which issues. A `lost` run comes back when its machine does.
 */
export const failAbandonedDispatches = async (tx: CloudDatabase) => {
  // Linked again is the same machine, but work that it never took was meant for the link before.
  const isUnlinked = sql`not exists (
    select 1 from ${environmentLinks} where ${environmentLinks.revokedAt} is null
      and ${environmentLinks.orgId} = ${issueDispatches.orgId}
      and ${environmentLinks.environmentId} = ${issueDispatches.environmentId}
      and case when ${issueDispatches.machineKey} is null
        then ${environmentLinks.createdAt} <= ${issueDispatches.createdAt}
        else ${environmentLinks.environmentPublicKey} = ${issueDispatches.machineKey} end)`;
  const isSilent = sql`coalesce(${issueDispatches.lastReportedAt}, ${issueDispatches.dispatchedAt}) < now() - ${SILENCE}`;
  const isAbandoned = or(
    and(inArray(issueDispatches.status, ON_MACHINE), or(isSilent, isUnlinked)),
    and(eq(issueDispatches.status, "queued"), isUnlinked),
  );
  // Before their runs, as every report takes them. One that is busy has its turn next time.
  const locked = await tx
    .select({ id: issues.id })
    .from(issues)
    .where(
      inArray(
        issues.id,
        tx.select({ id: issueDispatches.issueId }).from(issueDispatches).where(isAbandoned),
      ),
    )
    .orderBy(asc(issues.id))
    .for("update", { skipLocked: true });
  const abandoned = await tx
    .select({
      row: issueDispatches,
      isUnlinked: sql<boolean>`${isUnlinked}`,
      label: machineLabel,
      scopeKey: issueScopes.key,
      issue: { id: issues.id, title: issues.title, authorUserId: issues.authorUserId },
      number: issues.number,
    })
    .from(issueDispatches)
    .innerJoin(issues, eq(issues.id, issueDispatches.issueId))
    .innerJoin(issueScopes, eq(issueScopes.id, issues.scopeId))
    .where(
      and(
        isAbandoned,
        inArray(
          issues.id,
          locked.map(({ id }) => id),
        ),
      ),
    )
    .orderBy(asc(issueDispatches.id))
    .for("update", { of: issueDispatches, skipLocked: true });
  for (const { row, label, ...found } of abandoned) {
    const status = row.status === "queued" ? "failed" : "lost";
    await tx
      .update(issueDispatches)
      .set({
        ...STOPPED,
        status,
        errorMessage: !found.isUnlinked
          ? "Nobody has heard from the machine for 24 hours."
          : row.status === "queued"
            ? "The machine was unlinked before it took this."
            : "The machine was unlinked while it worked on this.",
      })
      .where(eq(issueDispatches.id, row.id));
    if (row.commentId !== null) {
      await tx
        .update(issueComments)
        .set({
          body: describeRun(label ?? "a machine", { ...row, status: "lost" }),
          updatedAt: sql`now()`,
        })
        .where(eq(issueComments.id, row.commentId));
    }
  }
  await tx
    .update(issues)
    .set({ updatedAt: sql`now()` })
    .where(
      inArray(
        issues.id,
        abandoned.map(({ row }) => row.issueId),
      ),
    );
  // Apart from the updates, as every audit entry comes after the other locks.
  for (const { row, scopeKey, number } of abandoned) {
    await recordAudit(tx, {
      action: row.status === "queued" ? "issue.dispatch_failed" : "issue.dispatch_lost",
      orgId: row.orgId,
      targetType: "issue",
      targetId: `${scopeKey}-${number}`,
      metadata: { dispatchId: row.id, environmentId: row.environmentId, threadId: row.threadId },
    });
  }
  // A skip only explains a day that someone still remembers.
  await tx
    .delete(issueDispatches)
    .where(
      and(
        eq(issueDispatches.status, "skipped"),
        lt(issueDispatches.createdAt, sql`now() - interval '30 days'`),
      ),
    );
  for (const { row, issue, scopeKey, number } of abandoned) {
    const status = row.status === "queued" ? "failed" : "lost";
    // No thread tells of this, so the machine's owner hears of it too.
    await notifyRun(tx, row, issue, `${scopeKey}-${number}`, status, null);
  }
  return abandoned.map(({ row: { orgId }, scopeKey, number }) => ({
    orgId,
    scopeKey,
    issueKey: `${scopeKey}-${number}` as CabriCodeIssueKey,
  }));
};
