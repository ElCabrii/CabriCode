import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CABRICODE_DISPATCH_DEFAULT_PROMPT,
  type CabriCodeActiveDispatch,
  type CabriCodeClaimedDispatch,
  CabriCodeConflictError,
  type CabriCodeDispatchCompleteInput,
  type CabriCodeDispatchReportInput,
  CabriCodeForbiddenError,
  type CabriCodeIssueDispatch,
  type CabriCodeIssueDispatchInput,
  type CabriCodeIssueKey,
  type CabriCodeIssueScopeKey,
  CabriCodeNotFoundError,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { lockActiveOrg } from "../admin/guards.ts";
import { automationPause } from "../analytics/BudgetService.ts";
import type { AuditHeaders } from "../auth/audit.ts";
import { isActiveUser } from "../auth/organizations.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import { Uuid } from "../persistence/paging.ts";
import {
  environmentLinks,
  issueDispatches,
  issueDispatchRules,
  issueLabelAssignments,
  issueLabels,
  issues,
  issueScopes,
} from "../persistence/schema.ts";
import { applyReport } from "./dispatchReports.ts";
import {
  ALREADY_ACTIVE,
  auditCancelled,
  auditDispatches,
  cancelLocked,
  dispatchProblem,
  findTarget,
  isRuleActive,
  mayRuleReach,
  mayStart,
  NOT_OPTED_IN,
  occupancyOf,
  ON_MACHINE,
  queueDispatch,
  toDispatch,
} from "./dispatches.ts";
import * as IssueAccess from "./IssueAccess.ts";
import { findIssue } from "./Issues.ts";
import * as IssueStream from "./IssueStream.ts";
import { lockWritableScope } from "./scopes.ts";

type Principal = IssueAccess.Principal;
type MachineError = IssueAccess.AccessError | CabriCodeConflictError;

interface DispatchTarget {
  readonly environmentId: EnvironmentId;
  readonly dispatchId: string;
}

/** Hands issues to the agents of linked machines, which fetch their work themselves. */
export class IssueDispatchService extends Context.Service<
  IssueDispatchService,
  {
    readonly dispatch: (
      principal: Principal,
      params: { readonly scopeKey: CabriCodeIssueScopeKey; readonly issueKey: CabriCodeIssueKey },
      input: CabriCodeIssueDispatchInput,
      headers: AuditHeaders,
    ) => Effect.Effect<CabriCodeIssueDispatch, MachineError | CabriCodeValidationError>;
    /**
     * Oldest first, and only what the machine may begin now: what goes over a limit, or is
     * automatic while a budget pauses automation, stays queued and is not in here.
     */
    readonly listQueued: (
      principal: Principal,
      environmentId: EnvironmentId,
    ) => Effect.Effect<
      ReadonlyArray<CabriCodeIssueDispatch>,
      Exclude<IssueAccess.AccessError, CabriCodeNotFoundError>
    >;
    /**
     * Of any number of requests at once, one gets the work and the others a conflict. So do all of
     * them, and the work is cancelled, once nobody who stands behind it may use the machine. A
     * conflict over a limit leaves the work in the queue.
     */
    readonly claim: (
      principal: Principal,
      target: DispatchTarget,
    ) => Effect.Effect<CabriCodeClaimedDispatch, MachineError>;
    /** From a machine that says nothing after this. Links the thread and comments on the issue. */
    readonly complete: (
      principal: Principal,
      target: DispatchTarget,
      input: CabriCodeDispatchCompleteInput,
      headers: AuditHeaders,
    ) => Effect.Effect<CabriCodeIssueDispatch, MachineError>;
    /**
     * What the cloud believes the machine works on, and the `lost` runs it may still know about.
     * Asking shows that the machine is there, which keeps its runs from being lost.
     */
    readonly listActive: (
      principal: Principal,
      environmentId: EnvironmentId,
    ) => Effect.Effect<
      ReadonlyArray<CabriCodeActiveDispatch>,
      Exclude<IssueAccess.AccessError, CabriCodeNotFoundError>
    >;
    /** How a run goes, as often as the machine likes. What says nothing new changes nothing. */
    readonly report: (
      principal: Principal,
      target: DispatchTarget,
      input: CabriCodeDispatchReportInput,
      headers: AuditHeaders,
    ) => Effect.Effect<void, MachineError>;
  }
>()("@cabricode/cloud/issues/IssueDispatchService") {}

const MAX_LISTED = 50;
const MAX_ACTIVE = 200;
const isUuid = Schema.is(Uuid);
const MachineRefusal = Schema.Union([
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
]);
const isMachineRefusal = Schema.is(MachineRefusal);
const isRefusal = Schema.is(Schema.Union([MachineRefusal, CabriCodeValidationError]));
const isNotFound = Schema.is(CabriCodeNotFoundError);

const suspended = () => new CabriCodeConflictError({ detail: "The organization is suspended." });
const dispatchNotFound = () => new CabriCodeNotFoundError({ detail: "Dispatch not found." });
const ended = () => new CabriCodeConflictError({ detail: "This work is not being done." });
const machineOnly = () =>
  new CabriCodeForbiddenError({ detail: "Only the machine itself can take its work." });

export const layer = Layer.effect(
  IssueDispatchService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const { publicOrigin } = yield* CloudConfig.CloudConfig;
    const access = yield* IssueAccess.IssueAccess;
    const stream = yield* IssueStream.IssueStream;

    /** A refusal thrown in the body rolls back and arrives as itself. */
    const machineTransaction = <A>(
      operation: string,
      body: (tx: CloudDb.CloudDatabase) => Promise<A>,
    ) =>
      db
        .transaction(operation, body)
        .pipe(Effect.mapError((error) => (isMachineRefusal(error.cause) ? error.cause : error)));

    /** `IssueAccess` hides a suspended org from everyone. Its own members may know why. */
    const requireWritable = Effect.fnUntraced(function* (
      principal: Principal,
      scopeKey: CabriCodeIssueScopeKey,
    ) {
      return yield* access.requireIssueAccess(principal, scopeKey, "write").pipe(
        Effect.catchIf(isNotFound, (error) =>
          db
            .run("find-suspended-scope", (tx) =>
              tx
                .select({ id: issueScopes.id })
                .from(issueScopes)
                .innerJoin(organization, eq(organization.id, issueScopes.orgId))
                .innerJoin(member, eq(member.organizationId, organization.id))
                .innerJoin(user, eq(user.id, member.userId))
                .where(
                  and(
                    eq(issueScopes.key, scopeKey),
                    eq(member.userId, principal.userId),
                    isActiveUser,
                    isNotNull(organization.suspendedAt),
                  ),
                ),
            )
            .pipe(
              Effect.flatMap(
                (rows): Effect.Effect<never, CabriCodeConflictError | CabriCodeNotFoundError> =>
                  Effect.fail(rows.length > 0 ? suspended() : error),
              ),
            ),
        ),
      );
    });

    /** The machine's link, as long as its owner may still change issues. */
    const requireMachine = Effect.fnUntraced(function* (
      principal: Principal,
      environmentId: string,
    ) {
      const { environment } = principal;
      if (environment?.environmentId !== environmentId) return yield* machineOnly();
      yield* access
        .requireOrg(principal, environment.orgId, "write")
        .pipe(Effect.mapError((error) => (isNotFound(error) ? machineOnly() : error)));
      const link = yield* db.run("find-dispatch-machine", (tx) =>
        findTarget(tx, environment.orgId, environmentId),
      );
      // Someone else's machine under the same id.
      return link?.ownerUserId === principal.userId ? link : yield* machineOnly();
    });
    type Machine = Effect.Success<ReturnType<typeof requireMachine>>;

    /** Without what was queued for a machine that was linked under this id before. */
    const isFor = (machine: Machine) =>
      and(
        eq(issueDispatches.environmentId, machine.environmentId as EnvironmentId),
        eq(issueDispatches.orgId, machine.orgId),
        gte(issueDispatches.createdAt, machine.createdAt),
      )!;

    /** What it took, under an earlier link too. Without a key it was taken from an older cloud. */
    const isHeldBy = (machine: Machine) =>
      or(
        and(
          eq(issueDispatches.environmentId, machine.environmentId as EnvironmentId),
          eq(issueDispatches.orgId, machine.orgId),
          eq(issueDispatches.machineKey, machine.publicKey),
        ),
        and(isFor(machine), isNull(issueDispatches.machineKey)),
      )!;

    const findDispatch = async (tx: CloudDb.CloudDatabase, ofMachine: SQL, dispatchId: string) => {
      const [found] = isUuid(dispatchId)
        ? await tx
            .select({ issue: issues, scopeKey: issueScopes.key })
            .from(issueDispatches)
            .innerJoin(issues, eq(issues.id, issueDispatches.issueId))
            .innerJoin(issueScopes, eq(issueScopes.id, issues.scopeId))
            .where(and(eq(issueDispatches.id, dispatchId), ofMachine))
        : [];
      if (!found) throw dispatchNotFound();
      return found;
    };

    /** Takes what the machine says about one run, and tells the org's clients when it is news. */
    const takeReport = Effect.fnUntraced(function* (
      principal: Principal,
      { environmentId, dispatchId }: DispatchTarget,
      input: CabriCodeDispatchReportInput | CabriCodeDispatchCompleteInput,
      headers: AuditHeaders,
    ) {
      const machine = yield* requireMachine(principal, environmentId);
      const taken = yield* machineTransaction("report-dispatch", async (tx) => {
        const { issue, scopeKey } = await findDispatch(tx, isHeldBy(machine), dispatchId);
        const issueKey = `${scopeKey}-${issue.number}` as CabriCodeIssueKey;
        const applied = await applyReport(
          tx,
          { machine: { ...machine, environmentId }, dispatchId, issue, issueKey },
          input,
          headers,
        );
        if (applied === null) throw ended();
        const dispatch = toMachineDispatch(applied.row, { scopeKey, number: issue.number });
        return { ...applied, dispatch };
      });
      const { scopeKey, issueKey } = taken.dispatch;
      const events = [
        ...(taken.isNews ? [{ type: "issue", scopeKey, issueKey } as const] : []),
        ...(taken.isLinked ? [{ type: "thread-links", scopeKey, issueKey } as const] : []),
      ];
      if (events.length > 0) yield* stream.publish(machine.orgId, events);
      return taken.dispatch;
    });

    return IssueDispatchService.of({
      dispatch: Effect.fn("IssueDispatchService.dispatch")(
        function* (principal, params, input, headers) {
          const { scope } = yield* requireWritable(principal, params.scopeKey);
          const queued = yield* db
            .transaction("dispatch-issue", async (tx) => {
              const refused = await lockActiveOrg(tx, scope.orgId);
              if (refused) throw refused;
              // Before the issue, as deleting an account locks it first and then its dispatches.
              await tx
                .select({ id: user.id })
                .from(user)
                .where(eq(user.id, principal.userId))
                .for("key share");
              const current = await lockWritableScope(tx, scope.id);
              const issue = await findIssue(tx, current, params.issueKey, true);
              const rule =
                "ruleId" in input
                  ? await findRule(tx, current.id, input.ruleId)
                  : {
                      id: null,
                      createdByUserId: null,
                      targetEnvironmentId: input.targetEnvironmentId,
                      promptTemplate: input.promptTemplate ?? CABRICODE_DISPATCH_DEFAULT_PROMPT,
                      defaultProvider: input.defaultProvider ?? null,
                      defaultModel: input.defaultModel ?? null,
                    };
              const target = await findTarget(tx, current.orgId, rule.targetEnvironmentId);
              if (!target) {
                throw new CabriCodeNotFoundError({
                  detail: "This machine is not linked to the organization.",
                });
              }
              if (target.acceptsDispatches === false) {
                throw new CabriCodeConflictError({ detail: NOT_OPTED_IN });
              }
              const viaRule = rule.id !== null;
              if (viaRule && !(await mayRuleReach(tx, rule.createdByUserId, target))) {
                throw new CabriCodeForbiddenError({
                  detail:
                    "Whoever set up this rule may not use its machine any more. Ask an administrator to save it again.",
                });
              }
              if (!(await mayStart(tx, principal.userId, target, viaRule))) {
                throw new CabriCodeForbiddenError({
                  detail: "You need operate access to this machine to start an agent on it.",
                });
              }
              if (rule.id !== null && (await isRuleActive(tx, rule.id, issue.id))) {
                throw new CabriCodeConflictError({ detail: ALREADY_ACTIVE });
              }
              const labels = await tx
                .select({ name: issueLabels.name })
                .from(issueLabelAssignments)
                .innerJoin(issueLabels, eq(issueLabels.id, issueLabelAssignments.labelId))
                .where(eq(issueLabelAssignments.issueId, issue.id))
                .orderBy(asc(issueLabels.name));
              const dispatched = { scope: current, issue, labels: labels.map(({ name }) => name) };
              const row = await queueDispatch(tx, {
                dispatched,
                work: rule,
                triggerSource: "manual",
                requestedByUserId: principal.userId,
              });
              await auditDispatches(tx, dispatched, [row], headers);
              return toDispatch(row, { scopeKey: params.scopeKey, number: issue.number });
            })
            .pipe(Effect.mapError((error) => (isRefusal(error.cause) ? error.cause : error)));
          // Machines read their queue again whenever an issue of the org changes.
          yield* stream.publish(scope.orgId, [{ type: "issue", ...params }]);
          return queued;
        },
      ),

      listQueued: Effect.fn("IssueDispatchService.listQueued")(
        function* (principal, environmentId) {
          const machine = yield* requireMachine(principal, environmentId);
          // Only one whose operator turned it on asks, and older ones show it in no other way.
          if (machine.acceptsDispatches !== true) {
            yield* db.run("note-dispatch-opt-in", (tx) =>
              tx
                .update(environmentLinks)
                .set({ acceptsDispatches: true })
                .where(eq(environmentLinks.id, machine.id)),
            );
          }
          const rows = yield* db.run("list-queued-dispatches", async (tx) => {
            const { total, byRule, fullRuleIds } = await occupancyOf(tx, isHeldBy(machine));
            const pause = await automationPause(tx, {
              orgId: machine.orgId,
              userId: machine.ownerUserId,
            });
            const queued = await tx
              .select({
                row: issueDispatches,
                scopeKey: issueScopes.key,
                number: issues.number,
                maxConcurrent: issueDispatchRules.maxConcurrent,
              })
              .from(issueDispatches)
              .innerJoin(issues, eq(issues.id, issueDispatches.issueId))
              .innerJoin(issueScopes, eq(issueScopes.id, issues.scopeId))
              .leftJoin(issueDispatchRules, eq(issueDispatchRules.id, issueDispatches.ruleId))
              .where(
                and(
                  isFor(machine),
                  eq(issueDispatches.status, "queued"),
                  pause === undefined ? undefined : eq(issueDispatches.triggerSource, "manual"),
                  // In the query, or a long queue of one rule would hide every other.
                  or(
                    isNull(issueDispatches.ruleId),
                    notInArray(issueDispatches.ruleId, fullRuleIds),
                  ),
                ),
              )
              .orderBy(asc(issueDispatches.createdAt), asc(issueDispatches.id))
              .limit(MAX_LISTED);
            let free = machine.maxConcurrentDispatches - total;
            return queued.filter(({ row: { ruleId }, maxConcurrent }) => {
              const running = byRule.get(ruleId) ?? 0;
              if (free <= 0 || (maxConcurrent !== null && running >= maxConcurrent)) return false;
              free -= 1;
              byRule.set(ruleId, running + 1);
              return true;
            });
          });
          return rows.map(({ row, scopeKey, number }) =>
            toMachineDispatch(row, { scopeKey, number }),
          );
        },
      ),

      claim: Effect.fn("IssueDispatchService.claim")(function* (
        principal,
        { environmentId, dispatchId },
      ) {
        const machine = yield* requireMachine(principal, environmentId);
        const claimed = yield* machineTransaction("claim-dispatch", async (tx) => {
          // One claim at a time for a machine, or two could both take its last place.
          const [limits] = await tx
            .select({ max: environmentLinks.maxConcurrentDispatches })
            .from(environmentLinks)
            .where(eq(environmentLinks.id, machine.id))
            .for("no key update");
          const { issue, scopeKey } = await findDispatch(tx, isFor(machine), dispatchId);
          const isWaiting = and(
            eq(issueDispatches.id, dispatchId),
            eq(issueDispatches.status, "queued"),
          );
          const [waiting] = await tx.select().from(issueDispatches).where(isWaiting).for("update");
          const reason = waiting && (await dispatchProblem(tx, waiting));
          if (reason !== undefined) {
            await cancelLocked(tx, dispatchId, reason);
            const { issueKey } = toDispatch(waiting!, { scopeKey, number: issue.number });
            await auditCancelled(
              tx,
              [{ id: dispatchId, orgId: issue.orgId, environmentId, issueKey, reason }],
              { actorUserId: null },
            );
            // Returned, as an error would undo it.
            return { reason, scopeKey, issueKey };
          }
          const full =
            waiting &&
            (await fullness(
              tx,
              {
                onMachine: isHeldBy(machine),
                max: limits?.max ?? 0,
                orgId: machine.orgId,
                userId: machine.ownerUserId,
              },
              waiting,
            ));
          if (full !== undefined) throw new CabriCodeConflictError({ detail: full });
          const [row] = await tx
            .update(issueDispatches)
            .set({
              status: "running",
              machineKey: machine.publicKey,
              dispatchedAt: sql`now()`,
              lastReportedAt: sql`now()`,
              updatedAt: sql`now()`,
            })
            .where(isWaiting)
            .returning();
          if (!row) {
            throw new CabriCodeConflictError({ detail: "This work is no longer waiting." });
          }
          return {
            ...toMachineDispatch(row, { scopeKey, number: issue.number }),
            issueTitle: issue.title,
            issueUrl: `${publicOrigin}/cabricode/issue/${scopeKey}-${issue.number}`,
            prompt: row.promptRendered,
            defaultProvider: row.defaultProvider,
            defaultModel: row.defaultModel,
            takesReports: true,
          };
        });
        if (!("reason" in claimed)) return claimed;
        const { reason, scopeKey, issueKey } = claimed;
        yield* stream.publish(machine.orgId, [{ type: "issue", scopeKey, issueKey }]);
        return yield* new CabriCodeConflictError({ detail: reason });
      }),

      complete: Effect.fn("IssueDispatchService.complete")(takeReport),

      listActive: Effect.fn("IssueDispatchService.listActive")(
        function* (principal, environmentId) {
          const machine = yield* requireMachine(principal, environmentId);
          return yield* db.transaction("list-active-dispatches", async (tx) => {
            const onMachine = and(isHeldBy(machine), inArray(issueDispatches.status, ON_MACHINE));
            // Rarely, as the machine asks every minute.
            const unheard = await tx
              .select({ id: issueDispatches.id })
              .from(issueDispatches)
              .where(
                and(
                  onMachine,
                  lt(issueDispatches.lastReportedAt, sql`now() - interval '5 minutes'`),
                ),
              )
              .orderBy(asc(issueDispatches.id))
              .for("update", { skipLocked: true });
            if (unheard.length > 0) {
              await tx
                .update(issueDispatches)
                .set({ lastReportedAt: sql`now()` })
                .where(
                  inArray(
                    issueDispatches.id,
                    unheard.map(({ id }) => id),
                  ),
                );
            }
            const rows = await tx
              .select({ row: issueDispatches, scopeKey: issueScopes.key, number: issues.number })
              .from(issueDispatches)
              .innerJoin(issues, eq(issues.id, issueDispatches.issueId))
              .innerJoin(issueScopes, eq(issueScopes.id, issues.scopeId))
              .where(
                or(
                  onMachine,
                  and(
                    isHeldBy(machine),
                    eq(issueDispatches.status, "lost"),
                    gte(issueDispatches.updatedAt, sql`now() - interval '30 days'`),
                  ),
                ),
              )
              .orderBy(desc(issueDispatches.createdAt), desc(issueDispatches.id))
              .limit(MAX_ACTIVE);
            return rows.map(({ row, scopeKey, number }) => ({
              id: row.id,
              scopeKey,
              issueKey: `${scopeKey}-${number}` as CabriCodeIssueKey,
              status: row.status,
              threadId: row.threadId,
              pullRequestUrls: row.pullRequestUrls,
            }));
          });
        },
      ),

      report: Effect.fn("IssueDispatchService.report")((principal, target, input, headers) =>
        takeReport(principal, target, input, headers).pipe(Effect.asVoid),
      ),
    });
  }),
);

/** Why the work has to stay in the queue for now, or undefined. Hold the lock of the link. */
const fullness = async (
  tx: CloudDb.CloudDatabase,
  {
    onMachine,
    max,
    ...machine
  }: {
    readonly onMachine: SQL;
    readonly max: number;
    readonly orgId: string;
    readonly userId: string;
  },
  { ruleId, triggerSource }: typeof issueDispatches.$inferSelect,
) => {
  const { total, fullRuleIds } = await occupancyOf(tx, onMachine);
  if (total >= max) return "The machine already runs as many agents as it may.";
  if (ruleId !== null && fullRuleIds.includes(ruleId)) {
    return "The rule already runs as many agents as it may.";
  }
  return triggerSource === "manual" ? undefined : automationPause(tx, machine);
};

/** As a machine from before schedules can read it. */
const toMachineDispatch: typeof toDispatch = (row, issue) => {
  const dispatch = toDispatch(row, issue);
  return dispatch.triggerSource === "schedule"
    ? { ...dispatch, triggerSource: "auto_rule" }
    : dispatch;
};

/** One that is on: a rule that is off starts nothing, by hand either. */
const findRule = async (tx: CloudDb.CloudDatabase, scopeId: string, ruleId: string) => {
  const [rule] = isUuid(ruleId)
    ? await tx
        .select()
        .from(issueDispatchRules)
        .where(and(eq(issueDispatchRules.id, ruleId), eq(issueDispatchRules.scopeId, scopeId)))
        .for("key share")
    : [];
  if (!rule) throw new CabriCodeNotFoundError({ detail: "Dispatch rule not found." });
  if (!rule.enabled) {
    throw new CabriCodeValidationError({ detail: "This dispatch rule is turned off." });
  }
  return rule;
};
