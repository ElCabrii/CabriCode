/**
 * The agents that the cloud hands an issue to: what each did, which rules this person may start by
 * hand, and deleting. These calls go straight to the cloud as the signed-in person. The tracker on
 * the machine, which agents use too, can do none of it.
 */
import {
  type CabriCodeDispatchStatus,
  CabriCodeIssueKey,
  type CabriCodeIssueRun,
  CabriCodeIssueScopeKey,
} from "@t3tools/contracts/cabricodeCloud";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, msg } from "gt-i18n";

import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import { formatRelativeTimeLabel } from "../relativeTime.ts";
import { makeCloudClient, signedInTarget } from "./cabricodeCloudClient.ts";
import { createRuntimeCommand } from "./runtime.ts";

/** While an issue is open. Its agents work for minutes, not seconds. */
const REFRESH = "30 seconds";
const isScopeKey = Schema.is(CabriCodeIssueScopeKey);
const isIssueKey = Schema.is(CabriCodeIssueKey);

/**
 * The issue at this address, as long as it lives on the cloud the person is signed in to. Another
 * cloud can have an issue with the same key, and that one must not be shown or deleted instead.
 */
const issueOn = (relayUrl: string, issueUrl: string) => {
  if (!URL.canParse(relayUrl) || !URL.canParse(issueUrl)) return null;
  const url = new URL(issueUrl);
  const [, issueKey, scopeKey] =
    /^\/cabricode\/issue\/(([^/]+)-[1-9][0-9]*)$/u.exec(url.pathname) ?? [];
  return url.host === new URL(relayUrl).host && isScopeKey(scopeKey) && isIssueKey(issueKey)
    ? { scopeKey, issueKey }
    : null;
};

export function createIssueAutomationAtoms<R, E>(
  runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>,
  options: { readonly label: string; readonly relayUrl: () => string },
) {
  const { label, relayUrl } = options;

  /** By the address of the issue. Null where there is nothing to show or do. */
  const automationAtom = Atom.family((issueUrl: string) =>
    runtime
      .atom((get) => {
        const session = get(managedRelaySessionAtom);
        const params = issueOn(relayUrl(), issueUrl);
        if (session === null || params === null) return Effect.succeed(null);
        return signedInTarget(relayUrl(), session).pipe(
          Effect.flatMap((target) => makeCloudClient(target.relayUrl, target.sessionJwt)),
          Effect.flatMap((client) => client.issueAutomation.get({ params })),
          Effect.catchTags({ CabriCodeNotFoundError: () => Effect.succeed(null) }),
          Effect.catchIf(
            // A cloud from before this route.
            (error) => HttpClientError.isHttpClientError(error) && error.response?.status === 404,
            () => Effect.succeed(null),
          ),
        );
      })
      .pipe(Atom.withRefresh(REFRESH), Atom.withLabel(`${label}:issue-automation:${issueUrl}`)),
  );

  const connect = Effect.fnUntraced(function* (
    registry: AtomRegistry.AtomRegistry,
    issueUrl: string,
  ) {
    const target = yield* signedInTarget(relayUrl(), registry.get(managedRelaySessionAtom));
    const params = issueOn(relayUrl(), issueUrl);
    // The apps offer nothing for an issue of another cloud.
    if (params === null) return yield* Effect.die(new Error("Not an issue of this cloud."));
    return { client: yield* makeCloudClient(target.relayUrl, target.sessionJwt), params };
  });
  const refresh = (registry: AtomRegistry.AtomRegistry, issueUrl: string) =>
    Effect.sync(() => registry.refresh(automationAtom(issueUrl)));

  const handToAgent = createRuntimeCommand(runtime, {
    label: `${label}:hand-to-agent`,
    execute: (input: { readonly issueUrl: string; readonly ruleId: string }, registry) =>
      connect(registry, input.issueUrl).pipe(
        Effect.flatMap(({ client, params }) =>
          client.issueDispatchClient.dispatch({ params, payload: { ruleId: input.ruleId } }),
        ),
        // Also after a refusal: an agent may have taken it meanwhile.
        Effect.ensuring(refresh(registry, input.issueUrl)),
      ),
  });
  const deleteIssue = createRuntimeCommand(runtime, {
    label: `${label}:delete-issue`,
    execute: (issueUrl: string, registry) =>
      connect(registry, issueUrl).pipe(
        Effect.flatMap(({ client, params }) => client.issueAutomation.deleteIssue({ params })),
      ),
  });
  const deleteComment = createRuntimeCommand(runtime, {
    label: `${label}:delete-issue-comment`,
    execute: (input: { readonly issueUrl: string; readonly commentId: string }, registry) =>
      connect(registry, input.issueUrl).pipe(
        Effect.flatMap(({ client, params }) =>
          client.issueAutomation.deleteComment({
            params: { ...params, commentId: input.commentId },
          }),
        ),
        Effect.ensuring(refresh(registry, input.issueUrl)),
      ),
  });

  return { automationAtom, handToAgent, deleteIssue, deleteComment };
}

export type IssueRunTone = "busy" | "attention" | "done" | "failed" | "muted";

const RUN_STATUS: Record<
  CabriCodeDispatchStatus,
  { readonly label: string; readonly tone: IssueRunTone }
> = {
  queued: { label: msg("Waiting for its turn"), tone: "muted" },
  dispatched: { label: msg("An agent is starting"), tone: "busy" },
  running: { label: msg("An agent is working on it"), tone: "busy" },
  waiting: { label: msg("The agent waits for an answer"), tone: "attention" },
  completed: { label: msg("An agent started"), tone: "done" },
  finished: { label: msg("The agent finished"), tone: "done" },
  failed: { label: msg("The agent failed"), tone: "failed" },
  cancelled: { label: msg("Cancelled"), tone: "muted" },
  skipped: { label: msg("No agent started"), tone: "muted" },
  lost: { label: msg("The machine stopped answering"), tone: "failed" },
};

/** One run as the apps show it: what became of it, then where, by which rule and when. */
export function issueRunView(run: CabriCodeIssueRun, now: number, m: M) {
  const { label, tone } = RUN_STATUS[run.status];
  return {
    title: m(label),
    tone,
    facts: [
      ...(run.environmentLabel === null ? [] : [run.environmentLabel]),
      ...(run.ruleName === null ? [] : [run.ruleName]),
      formatRelativeTimeLabel(run.updatedAt, m, now),
    ].join(" · "),
    // At most one of the two is there.
    detail: run.errorMessage ?? run.resultText,
  };
}

/** Whether the person who reads the issue may delete it or this comment on it. The cloud decides again. */
export const mayDeleteFromIssue = (
  automation: { readonly mayDelete: "none" | "own" | "all"; readonly viewer: string } | null,
  written: { readonly author: { readonly login: string } | null },
) =>
  automation !== null &&
  (automation.mayDelete === "all" ||
    (automation.mayDelete === "own" && written.author?.login === automation.viewer));
