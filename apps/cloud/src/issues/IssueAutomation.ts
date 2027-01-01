import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CabriCodeForbiddenError,
  type CabriCodeIssueAutomation,
  type CabriCodeIssueKey,
  type CabriCodeIssueScopeKey,
  CabriCodeNotFoundError,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, desc, eq, inArray, ne, type SQL, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { type AuditHeaders, recordAudit } from "../auth/audit.ts";
import * as CloudDb from "../db.ts";
import { Uuid } from "../persistence/paging.ts";
import {
  issueComments,
  issueDispatches,
  issueDispatchRules,
  issues,
  issueScopes,
} from "../persistence/schema.ts";
import { ACTIVE, findTarget, machineLabel, mayRuleReach, mayStart } from "./dispatches.ts";
import * as IssueAccess from "./IssueAccess.ts";
import { findIssue } from "./Issues.ts";
import * as IssueStream from "./IssueStream.ts";

interface IssueParams {
  readonly scopeKey: CabriCodeIssueScopeKey;
  readonly issueKey: CabriCodeIssueKey;
}

const MAX_RUNS = 20;
const MAX_SKIPS = 5;
const MAX_RULES = 50;

/** What only a person may do to an issue, and what agents did to it. */
export class IssueAutomation extends Context.Service<
  IssueAutomation,
  {
    readonly get: (
      principal: IssueAccess.Principal,
      params: IssueParams,
    ) => Effect.Effect<CabriCodeIssueAutomation, IssueAccess.AccessError>;
    /**
     * For its author and for who manages the org, in an archived scope too: what should never have
     * been written has to go wherever it is.
     */
    readonly deleteIssue: (
      principal: IssueAccess.Principal,
      params: IssueParams,
      headers: AuditHeaders,
    ) => Effect.Effect<void, IssueAccess.AccessError>;
    /** For the same people. What an agent said in it goes from its run as well. */
    readonly deleteComment: (
      principal: IssueAccess.Principal,
      params: IssueParams & { readonly commentId: string },
      headers: AuditHeaders,
    ) => Effect.Effect<void, IssueAccess.AccessError>;
  }
>()("@cabricode/cloud/issues/IssueAutomation") {}

const isUuid = Schema.is(Uuid);
const isRefusal = Schema.is(Schema.Union([CabriCodeNotFoundError, CabriCodeForbiddenError]));
const notYours = (what: string) =>
  new CabriCodeForbiddenError({
    detail: `Only its author, or an owner or admin of the organization, can delete ${what}.`,
  });

export const layer = Layer.effect(
  IssueAutomation,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const access = yield* IssueAccess.IssueAccess;
    const stream = yield* IssueStream.IssueStream;

    /** Deletes something on the issue, whose row is locked, and tells the org's clients. */
    const remove = Effect.fnUntraced(function* (
      principal: IssueAccess.Principal,
      { scopeKey, issueKey }: IssueParams,
      body: (
        tx: CloudDb.CloudDatabase,
        issue: typeof issues.$inferSelect,
        mayDeleteOf: (authorUserId: string | null) => boolean,
      ) => Promise<void>,
    ) {
      const { scope, org } = yield* access.requireIssueAccess(principal, scopeKey, "write");
      const manages = IssueAccess.canManage(org.role);
      yield* db
        .transaction("delete-from-issue", async (tx) => {
          // Before its issues, as everyone who writes to them takes it.
          await tx
            .select({ id: issueScopes.id })
            .from(issueScopes)
            .where(eq(issueScopes.id, scope.id))
            .for("key share");
          const issue = await findIssue(tx, scope, issueKey, true);
          await body(tx, issue, (author) => manages || author === principal.userId);
        })
        .pipe(Effect.mapError((error) => (isRefusal(error.cause) ? error.cause : error)));
      yield* stream.publish(scope.orgId, [{ type: "issue", scopeKey, issueKey }]);
    });

    return IssueAutomation.of({
      get: Effect.fn("IssueAutomation.get")(function* (principal, { scopeKey, issueKey }) {
        const { scope, org, viewer } = yield* access.requireIssueAccess(
          principal,
          scopeKey,
          "read",
        );
        const writes = IssueAccess.canWrite(org.role);
        return yield* db
          .run("read-issue-automation", async (tx): Promise<CabriCodeIssueAutomation> => {
            const issue = await findIssue(tx, scope, issueKey);
            const newest = (match: SQL, limit: number) =>
              tx
                .select({
                  row: issueDispatches,
                  ruleName: issueDispatchRules.name,
                  environmentLabel: machineLabel,
                })
                .from(issueDispatches)
                .leftJoin(issueDispatchRules, eq(issueDispatchRules.id, issueDispatches.ruleId))
                .where(and(eq(issueDispatches.issueId, issue.id), match))
                .orderBy(
                  // What has not ended is never left out for what has.
                  desc(inArray(issueDispatches.status, ACTIVE)),
                  desc(issueDispatches.createdAt),
                  desc(issueDispatches.id),
                )
                .limit(limit);
            // Apart, or a rule that is skipped every day would hide the run that it waits for.
            const runs = [
              ...(await newest(ne(issueDispatches.status, "skipped"), MAX_RUNS)),
              ...(await newest(eq(issueDispatches.status, "skipped"), MAX_SKIPS)),
            ].toSorted((a, b) => b.row.createdAt.getTime() - a.row.createdAt.getTime());
            const rules =
              writes && scope.archivedAt === null
                ? await tx
                    .select()
                    .from(issueDispatchRules)
                    .where(
                      and(
                        eq(issueDispatchRules.scopeId, scope.id),
                        eq(issueDispatchRules.enabled, true),
                      ),
                    )
                    .orderBy(asc(issueDispatchRules.name), asc(issueDispatchRules.id))
                    .limit(MAX_RULES)
                : [];
            // Rules mostly share a few machines, and each needs several reads.
            const targets = new Map<string, Awaited<ReturnType<typeof findTarget>>>();
            const startable: Array<CabriCodeIssueAutomation["rules"][number]> = [];
            for (const rule of rules) {
              const id = rule.targetEnvironmentId;
              if (!targets.has(id)) targets.set(id, await findTarget(tx, scope.orgId, id));
              const target = targets.get(id);
              if (
                target &&
                (await mayRuleReach(tx, rule.createdByUserId, target)) &&
                (await mayStart(tx, principal.userId, target, true))
              ) {
                startable.push({
                  id: rule.id,
                  name: rule.name,
                  environmentLabel: target.label,
                  acceptsDispatches: target.acceptsDispatches !== false,
                });
              }
            }
            return {
              runs: runs.map(({ row, ...names }) => ({
                id: row.id,
                status: row.status,
                triggerSource: row.triggerSource,
                ...names,
                environmentId: row.environmentId as EnvironmentId,
                threadId: row.threadId,
                resultText: row.resultText,
                pullRequestUrls: row.pullRequestUrls,
                errorMessage: row.errorMessage,
                createdAt: row.createdAt.toISOString(),
                updatedAt: row.updatedAt.toISOString(),
              })),
              rules: startable,
              viewer,
              mayDelete: IssueAccess.canManage(org.role) ? "all" : writes ? "own" : "none",
            };
          })
          .pipe(Effect.mapError((error) => (isRefusal(error.cause) ? error.cause : error)));
      }),

      deleteIssue: Effect.fn("IssueAutomation.deleteIssue")(function* (principal, params, headers) {
        yield* remove(principal, params, async (tx, issue, mayDeleteOf) => {
          if (!mayDeleteOf(issue.authorUserId)) throw notYours("an issue");
          // Deleting the issue changes these rows, in whatever order the database finds them.
          await tx
            .select({ id: issueDispatchRules.id })
            .from(issueDispatchRules)
            .where(eq(issueDispatchRules.scheduleIssueId, issue.id))
            .orderBy(asc(issueDispatchRules.id))
            .for("no key update");
          await tx
            .select({ id: issueDispatches.id })
            .from(issueDispatches)
            .where(eq(issueDispatches.issueId, issue.id))
            .orderBy(asc(issueDispatches.id))
            .for("update");
          await tx.delete(issues).where(eq(issues.id, issue.id));
          await recordAudit(tx, {
            action: "issue.deleted",
            orgId: issue.orgId,
            actorUserId: principal.userId,
            targetType: "issue",
            targetId: params.issueKey,
            metadata: { authorUserId: issue.authorUserId },
            headers,
          });
        });
      }),

      deleteComment: Effect.fn("IssueAutomation.deleteComment")(function* (
        principal,
        { commentId, ...params },
        headers,
      ) {
        yield* remove(principal, params, async (tx, issue, mayDeleteOf) => {
          const isThisOne = and(
            eq(issueComments.id, commentId),
            eq(issueComments.issueId, issue.id),
          );
          const [comment] = isUuid(commentId)
            ? await tx
                .select({ authorUserId: issueComments.authorUserId })
                .from(issueComments)
                .where(isThisOne)
            : [];
          if (!comment) throw new CabriCodeNotFoundError({ detail: "Comment not found." });
          if (!mayDeleteOf(comment.authorUserId)) throw notYours("a comment");
          await tx
            .update(issueDispatches)
            .set({ commentId: null, resultText: null })
            .where(eq(issueDispatches.commentId, commentId));
          await tx.delete(issueComments).where(isThisOne);
          await tx
            .update(issues)
            .set({ updatedAt: sql`now()` })
            .where(eq(issues.id, issue.id));
          await recordAudit(tx, {
            action: "issue.comment_deleted",
            orgId: issue.orgId,
            actorUserId: principal.userId,
            targetType: "issue",
            targetId: params.issueKey,
            metadata: { commentId, authorUserId: comment.authorUserId },
            headers,
          });
        });
      }),
    });
  }),
);
