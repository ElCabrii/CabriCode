import type { CabriCodeDispatchSchedule } from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { nextScheduledRunAt } from "@t3tools/shared/cabricodeSchedule";
import { and, asc, eq, isNotNull, isNull, lte, sql } from "drizzle-orm";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { lockActiveOrg } from "../admin/guards.ts";
import { publishIssueEvent } from "../auth/audit.ts";
import * as CloudDb from "../db.ts";
import { organization, user } from "../persistence/auth-schema.ts";
import {
  issueDispatchRules,
  issueLabelAssignments,
  issueLabels,
  issues,
  issueScopes,
} from "../persistence/schema.ts";
import {
  auditDispatches,
  type DispatchRow,
  type DispatchRule,
  issueKeyOf,
  queueDispatch,
  ruleProblem,
  skipDispatch,
} from "./dispatches.ts";
import { insertIssue } from "./Issues.ts";
import * as IssueStream from "./IssueStream.ts";

/** The next time of day that is due, where the schedule's people are. Null without any. */
export const nextRunAfter = (
  { timeOfDay, weekdays, timeZone }: CabriCodeDispatchSchedule,
  now: DateTime.Utc,
): Date | null => {
  const next = nextScheduledRunAt(
    { type: "fixed_time", timeOfDay, weekdays },
    // Checked when it was saved.
    DateTime.setZone(now, DateTime.zoneMakeNamedUnsafe(timeZone)),
  );
  return next && DateTime.toDateUtc(next);
};

const MAX_RUNS_AT_ONCE = 100;

/** The issue that the rule's runs are about: the one from before while it is open, or a new one. */
const scheduledIssue = async (tx: CloudDb.CloudDatabase, rule: DispatchRule) => {
  const [open] =
    rule.scheduleIssueId === null
      ? []
      : await tx
          .select()
          .from(issues)
          .where(and(eq(issues.id, rule.scheduleIssueId), eq(issues.stateCategory, "open")))
          .for("update");
  if (!open) {
    const filed = await insertIssue(tx, rule.scopeId, {
      title: rule.name,
      body: "CabriCode filed this issue for a scheduled rule. Every run of the rule reports here as long as the issue is open. Once it is closed, the next run files a new one.",
      labels: [],
      authorUserId: rule.createdByUserId,
    });
    return { dispatched: filed, isNew: true };
  }
  const [scope] = await tx.select().from(issueScopes).where(eq(issueScopes.id, rule.scopeId));
  const labels = await tx
    .select({ name: issueLabels.name })
    .from(issueLabelAssignments)
    .innerJoin(issueLabels, eq(issueLabels.id, issueLabelAssignments.labelId))
    .where(eq(issueLabelAssignments.issueId, open.id))
    .orderBy(asc(issueLabels.name));
  return {
    dispatched: { scope: scope!, issue: open, labels: labels.map(({ name }) => name) },
    isNew: false,
  };
};

/**
 * Runs one rule if it is still due. Its next time is saved with the work it queues, so a restart
 * neither repeats a run nor forgets one: times that passed meanwhile run once, late. The machine
 * may be offline. The work waits for it like any other.
 */
const runRule = async (tx: CloudDb.CloudDatabase, ruleId: string, now: DateTime.Utc) => {
  const [found] = await tx
    .select({ orgId: issueDispatchRules.orgId, scopeId: issueDispatchRules.scopeId })
    .from(issueDispatchRules)
    .where(eq(issueDispatchRules.id, ruleId));
  if (!found || (await lockActiveOrg(tx, found.orgId))) return null;
  const isDue = and(
    eq(issueDispatchRules.id, ruleId),
    eq(issueDispatchRules.enabled, true),
    lte(issueDispatchRules.nextRunAt, sql`now()`),
  );
  const [author] = await tx
    .select({ id: user.id })
    .from(user)
    .innerJoin(issueDispatchRules, eq(issueDispatchRules.createdByUserId, user.id))
    .where(eq(issueDispatchRules.id, ruleId))
    .for("key share", { of: user });
  // Filing an issue takes this lock as well. It also keeps a second worker out until we are done.
  const [scope] = await tx
    .select({ archivedAt: issueScopes.archivedAt })
    .from(issueScopes)
    .where(eq(issueScopes.id, found.scopeId))
    .for("no key update");
  if (!scope || scope.archivedAt !== null) return null;
  const [rule] = await tx.select().from(issueDispatchRules).where(isDue);
  if (!rule?.schedule || rule.createdByUserId !== (author?.id ?? null)) return null;

  // From the time that is due when our clock is behind the database's, or it would be due again.
  const from = DateTime.max(now, DateTime.fromDateUnsafe(rule.nextRunAt!));
  const { dispatched, isNew } = await scheduledIssue(tx, rule);
  const [moved] = await tx
    .update(issueDispatchRules)
    .set({ nextRunAt: nextRunAfter(rule.schedule, from), scheduleIssueId: dispatched.issue.id })
    // An administrator may have changed it since it was read.
    .where(and(isDue, eq(issueDispatchRules.updatedAt, rule.updatedAt)))
    .returning({ id: issueDispatchRules.id });
  if (!moved) throw new Error("The rule changed while it ran. It is tried again.");

  const input = {
    dispatched,
    work: rule,
    triggerSource: "schedule",
    requestedByUserId: rule.createdByUserId,
  } as const;
  const problem = await ruleProblem(tx, rule, dispatched.issue.id, rule.createdByUserId);
  const queued: Array<DispatchRow> = [];
  if (problem === undefined) queued.push(await queueDispatch(tx, input));
  else await skipDispatch(tx, input, problem);
  await tx
    .update(issues)
    .set({ updatedAt: sql`now()` })
    .where(eq(issues.id, dispatched.issue.id));
  const issueKey = issueKeyOf(dispatched);
  if (isNew) {
    await publishIssueEvent(tx, {
      action: "issue.created",
      orgId: rule.orgId,
      actorUserId: rule.createdByUserId,
      issueKey,
    });
  }
  await auditDispatches(tx, dispatched, queued);
  return { orgId: rule.orgId as CabriCodeOrgId, scopeKey: dispatched.scope.key, issueKey };
};

/** Starts what is due, each rule on its own: one that fails holds up no other. */
export const runScheduledRules = Effect.gen(function* () {
  const db = yield* CloudDb.CloudDb;
  const stream = yield* IssueStream.IssueStream;
  const due = yield* db.run("find-due-rules", (tx) =>
    tx
      .select({ id: issueDispatchRules.id })
      .from(issueDispatchRules)
      .innerJoin(organization, eq(organization.id, issueDispatchRules.orgId))
      .innerJoin(issueScopes, eq(issueScopes.id, issueDispatchRules.scopeId))
      .where(
        and(
          isNotNull(issueDispatchRules.nextRunAt),
          lte(issueDispatchRules.nextRunAt, sql`now()`),
          eq(issueDispatchRules.enabled, true),
          isNull(organization.suspendedAt),
          isNull(issueScopes.archivedAt),
        ),
      )
      .orderBy(asc(issueDispatchRules.nextRunAt), asc(issueDispatchRules.id))
      .limit(MAX_RUNS_AT_ONCE),
  );
  const now = yield* DateTime.now;
  yield* Effect.forEach(
    due,
    ({ id }) =>
      db
        .transaction("run-scheduled-rule", (tx) => runRule(tx, id, now))
        .pipe(
          Effect.tap((ran) =>
            ran === null
              ? Effect.void
              : stream.publish(ran.orgId, [
                  { type: "issue", scopeKey: ran.scopeKey, issueKey: ran.issueKey },
                ]),
          ),
          Effect.catch((error) => Effect.logWarning("Running a scheduled rule failed", error)),
        ),
    { discard: true },
  );
});
