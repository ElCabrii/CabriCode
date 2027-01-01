/**
 * How the thread of a dispatched issue goes, in the words the cloud shows to the org.
 *
 * @module cloud/cabricodeDispatchProgress
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CABRICODE_DISPATCH_MAX_PULL_REQUESTS,
  CABRICODE_DISPATCH_RESULT_MAX_LENGTH,
  type CabriCodeDispatchReportInput,
} from "@t3tools/contracts/cabricodeCloud";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import { subagentUserWait } from "@t3tools/shared/agentAwareness";
import { sanitizeSharedText } from "@t3tools/shared/cabricodeSharedText";
import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";

type Progress = Pick<CabriCodeDispatchReportInput, "status" | "errorMessage">;

const RUNNING: Progress = { status: "running" };
const WAITING: Progress = { status: "waiting" };
// Never the provider's own message: it can hold a path or a key, and the whole org reads this.
const failed = (errorMessage: string): Progress => ({ status: "failed", errorMessage });

/** The part that the thread's own summary tells. */
export const progressOf = (
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "activityRunStatus"
    | "deletedAt"
    | "hasActionableProposedPlan"
    | "lastErrorClass"
    | "latestRunBackgroundWake"
    | "limitRecovery"
    | "pendingBackgroundTasks"
    | "pendingRuntimeRequest"
    | "status"
  > | null,
): Progress => {
  if (thread === null || thread.deletedAt !== null) return failed("Someone deleted the thread.");
  const request = thread.pendingRuntimeRequest;
  const tasks = thread.pendingBackgroundTasks ?? [];
  if (
    (request !== null && request.kind !== "auth_refresh") ||
    backgroundWorkNeedsUserAction(tasks)
  ) {
    return WAITING;
  }
  switch (thread.activityRunStatus ?? thread.status) {
    case "queued":
    case "preparing":
    case "starting":
    case "running":
    case "waiting":
      return RUNNING;
    case "completed":
      if (backgroundWorkHoldsCompletion(tasks) || monitorHoldsWakeCompletion(thread)) {
        return RUNNING;
      }
      return thread.hasActionableProposedPlan ? WAITING : { status: "finished" };
    case "failed":
      if (thread.limitRecovery?.autoResume === true) return RUNNING;
      return failed(
        thread.lastErrorClass === "usage_limit"
          ? "The agent reached its usage limit."
          : "The agent stopped with an error. Open its thread for the details.",
      );
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return failed("Someone stopped the agent.");
    case "idle":
      return failed("The agent never began.");
  }
};

const clipResult = (text: string) => {
  const clean = sanitizeSharedText(text).trim();
  return clean.length > CABRICODE_DISPATCH_RESULT_MAX_LENGTH
    ? `${clean.slice(0, CABRICODE_DISPATCH_RESULT_MAX_LENGTH - 1)}…`
    : clean;
};

/** What the cloud may hear about the thread now: its state, and at the end also what came of it. */
export const readDispatchProgress = Effect.fn("cabricodeDispatchProgress.read")(function* (
  threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getThreadRecords" | "getThreadShell" | "listAppOwnedChildThreadIds"
  >,
  threadId: ThreadId,
) {
  const thread = yield* threads.getThreadShell(threadId);
  let progress = progressOf(thread);
  if (thread === null) return { ...progress, threadId };
  if (progress.status === "running") {
    const children = yield* Effect.forEach(
      yield* threads.listAppOwnedChildThreadIds(threadId),
      threads.getThreadShell,
    );
    if (children.some((child) => child !== null && subagentUserWait(child) !== null)) {
      progress = WAITING;
    }
  }
  const pullRequestUrls = threadPullRequestsOf(thread)
    .filter(({ source, url }) => source !== "stack-dismissed" && /^https?:\/\//u.test(url))
    .map(({ url }) => url)
    .slice(0, CABRICODE_DISPATCH_MAX_PULL_REQUESTS);
  const report = { ...progress, threadId, pullRequestUrls };
  if (progress.status !== "finished" || thread.latestRunId === null) return report;
  const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
    runIds: [thread.latestRunId],
  });
  const run = runs[0];
  if (run === undefined) return report;
  const records = yield* threads.getThreadRecords(
    threadId,
    ["messages", "turnItems", "providerTurns"],
    {
      messageRoles: ["assistant"],
      messageRunIds: [run.id],
      turnItemRunId: run.id,
      turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
      providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
    },
  );
  const resultText = clipResult(subagentResultForRun(records, run).text);
  return resultText === "" ? report : { ...report, resultText };
});
