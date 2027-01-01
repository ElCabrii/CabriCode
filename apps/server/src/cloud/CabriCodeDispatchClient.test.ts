import { CABRICODE_KIND } from "@cabricode/issue-tracker-cabricode/shared/issueUrl";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as CabriCodeIssueSync from "../issue/CabriCodeIssueSync.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CabriCodeDispatchClient from "./CabriCodeDispatchClient.ts";
import { progressOf } from "./cabricodeDispatchProgress.ts";
import { RELAY_ENVIRONMENT_CREDENTIAL_SECRET, RELAY_URL_SECRET } from "./config.ts";

const AT = "2026-12-29T10:00:00.000Z";
const PROJECT = ProjectId.make("project-1");
const queued = (id: string, scopeKey = "WEB") => ({
  id,
  scopeKey,
  issueKey: `${scopeKey}-1`,
  environmentId: "env-1",
  status: "queued",
  triggerSource: "auto_rule",
  createdAt: AT,
});

const RUN = { id: "run-1", status: "completed", activeAttemptId: null };
const thread = (status: string, rest: object = {}) => ({
  status,
  deletedAt: null,
  pendingRuntimeRequest: null,
  hasActionableProposedPlan: false,
  latestRunId: RUN.id,
  ...rest,
});

/** In steps, so that each look is over before the next one. */
const pass = (seconds: number) =>
  Effect.repeat(TestClock.adjust("15 seconds"), { times: seconds / 15 - 1 });

/** A machine with one project on WEB's issues, whose cloud has `dispatches` for it. */
const start = Effect.fnUntraced(function* (
  dispatches: ReadonlyArray<ReturnType<typeof queued>>,
  {
    accept = "true",
    asked = {},
    cancelled = "",
    active = "old cloud",
    threads = {},
    ended = "",
  }: {
    readonly accept?: string;
    readonly asked?: object;
    readonly cancelled?: string;
    /** What the cloud believes runs here. */
    readonly active?:
      | "old cloud"
      | Array<{
          id: string;
          status: string;
          threadId: string | null;
          pullRequestUrls?: ReadonlyArray<string>;
        }>;
    readonly threads?: Record<string, object>;
    /** The run that is over for the cloud when the machine reports it. */
    readonly ended?: string;
  } = {},
) {
  const requests: Array<string> = [];
  const launched: Array<Parameters<ThreadLaunch.ThreadLaunchService["Service"]["launch"]>[0]> = [];
  const linked: Array<unknown> = [];
  /** What the machine told the cloud, by dispatch. */
  const reports = yield* Queue.unbounded<readonly [string, unknown]>();
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const { pathname } = new URL(request.url);
      expect(request.headers.authorization).toBe("Bearer credential");
      requests.push(`${request.method} ${pathname}`);
      const [, id = "", action] = /dispatches\/([^/]+)\/(\w+)$/u.exec(pathname) ?? [];
      const answer = (body: unknown, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      if (pathname.endsWith("/active-dispatches")) {
        return active === "old cloud"
          ? HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 }))
          : answer({
              dispatches: active.map((run) => ({
                scopeKey: "WEB",
                issueKey: "WEB-1",
                pullRequestUrls: [],
                ...run,
              })),
            });
      }
      if (action === undefined) return answer({ dispatches });
      if (action === "claim" && id === cancelled) {
        return answer({ _tag: "CabriCodeConflictError", detail: "Gone." }, 409);
      }
      if (action === "complete" || action === "report") {
        if (request.body._tag !== "Uint8Array") throw new Error("Sent no JSON.");
        const report = JSON.parse(new TextDecoder().decode(request.body.body));
        Queue.offerUnsafe(reports, [id, report]);
        if (id === ended) {
          return answer({ _tag: "CabriCodeConflictError", detail: "It ended." }, 409);
        }
        if (action === "report") {
          const run = active !== "old cloud" && active.find((candidate) => candidate.id === id);
          if (run) Object.assign(run, report);
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
        }
      }
      const dispatch = dispatches.find((candidate) => candidate.id === id)!;
      if (action === "complete") {
        const report = { status: "completed" };
        return answer({ ...dispatch, status: report.status });
      }
      return answer({
        ...dispatch,
        status: "running",
        issueTitle: "Login fails",
        issueUrl: `https://cloud.test/cabricode/issue/${dispatch.issueKey}`,
        prompt: "Fix the login",
        defaultProvider: null,
        defaultModel: null,
        ...asked,
      });
    }),
  );
  const secrets: Record<string, string> = {
    [RELAY_URL_SECRET]: "https://cloud.test",
    [RELAY_ENVIRONMENT_CREDENTIAL_SECRET]: "credential",
  };
  const project = {
    id: PROJECT,
    title: "web",
    workspaceRoot: "/workspace/web",
    defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-6" },
    scripts: [],
    createdAt: AT,
    updatedAt: AT,
  };
  const layerMachine = Layer.mergeAll(
    Layer.succeed(HostProcess.Environment, { CABRICODE_ACCEPT_ISSUE_DISPATCH: accept }),
    Layer.succeed(HttpClient.HttpClient, http),
    Layer.succeed(ServerSecretStore.ServerSecretStore, {
      get: (name: string) =>
        Effect.succeed(
          Option.map(Option.fromNullishOr(secrets[name]), (value) =>
            new TextEncoder().encode(value),
          ),
        ),
    } as never),
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
    } as never),
    Layer.succeed(CabriCodeIssueSync.CabriCodeIssueSync, {
      refreshes: Stream.concat(Stream.make(0), Stream.never),
      remoteThreads: () => Effect.succeed([]),
    }),
    Layer.succeed(IssueTrackerBindings.IssueTrackerBindingsRepository, {
      list: () => Effect.succeed(new Map([[PROJECT, { tracker: CABRICODE_KIND, scope: "WEB" }]])),
    } as never),
    Layer.succeed(ProjectService.ProjectService, {
      listShells: () => Effect.succeed([{ ...project, id: ProjectId.make("other") }, project]),
    } as never),
    Layer.succeed(ProviderRegistry.ProviderRegistry, {
      getProviders: Effect.succeed([
        { instanceId: "codex", driver: "codex", enabled: true },
        { instanceId: "off", driver: "codex", enabled: false },
      ]),
    } as never),
    Layer.succeed(ThreadLaunch.ThreadLaunchService, {
      isNonGitProject: () => Effect.succeed(false),
      launch: (input: (typeof launched)[number]) =>
        Effect.sync(() => {
          launched.push(input);
          return { threadId: ThreadId.make("thread-7") };
        }),
    } as never),
    Layer.succeed(ThreadManagement.ThreadManagementService, {
      getThreadShell: (id: string) => Effect.succeed(threads[id] ?? null),
      listAppOwnedChildThreadIds: () => Effect.succeed(["child"]),
      getThreadRecords: () =>
        Effect.succeed({
          runs: [RUN],
          messages: [
            {
              id: "m-1",
              runId: RUN.id,
              role: "assistant",
              text: "Fixed in /home/ana/web with token=abcdefghijklmnop.",
              createdAt: AT,
            },
          ],
          turnItems: [],
          providerTurns: [],
        }),
    } as never),
    Layer.succeed(ThreadIssueService.ThreadIssueService, {
      link: (input: unknown) =>
        Effect.sync(() => {
          linked.push(input);
          return { alreadyLinked: false };
        }),
    } as never),
    ServerSettings.layerTest(),
  );
  yield* Layer.build(CabriCodeDispatchClient.layer.pipe(Layer.provide(layerMachine)));
  return { requests, launched, linked, report: Queue.take(reports), reports };
});

describe("the issues the cloud hands to this machine", () => {
  it.effect("start a thread in the project of their scope, and the cloud hears which", () =>
    Effect.gen(function* () {
      const machine = yield* start([queued("d-0"), queued("d-1")], { cancelled: "d-0" });
      expect(yield* machine.report).toEqual(["d-1", { status: "completed", threadId: "thread-7" }]);
      expect(machine.launched).toMatchObject([
        {
          projectId: PROJECT,
          title: "WEB-1: Login fails",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-6" },
          workspaceStrategy: { type: "worktree", baseRef: "HEAD" },
          initialMessage: { text: "Fix the login" },
        },
      ]);
      expect(machine.linked).toMatchObject([
        { threadId: "thread-7", ref: { scope: "WEB", key: "WEB-1" }, source: "agent" },
      ]);
    }),
  );

  it.effect("use the provider and model the rule names", () =>
    Effect.gen(function* () {
      const asked = { defaultProvider: "codex", defaultModel: "gpt-5" };
      const machine = yield* start([queued("d-1")], { asked });
      yield* machine.report;
      expect(machine.launched[0]?.modelSelection).toEqual({ instanceId: "codex", model: "gpt-5" });
    }),
  );

  it.effect("say why they cannot start", () =>
    Effect.gen(function* () {
      const elsewhere = yield* start([queued("d-1", "API")]);
      expect(yield* elsewhere.report).toEqual([
        "d-1",
        { status: "failed", errorMessage: "No project on this machine uses the issues of API." },
      ]);
      const off = yield* start([queued("d-1")], { asked: { defaultProvider: "off" } });
      expect(yield* off.report).toEqual([
        "d-1",
        { status: "failed", errorMessage: 'The machine cannot use the provider "off".' },
      ]);
      expect([...elsewhere.launched, ...off.launched]).toEqual([]);
    }),
  );

  it.effect("are left alone unless the operator opted in", () =>
    Effect.gen(function* () {
      for (const accept of ["", "false", "1"]) {
        const machine = yield* start([queued("d-1")], { accept });
        yield* Effect.yieldNow;
        expect(machine.requests, accept).toEqual([]);
      }
    }),
  );

  it.effect("are reported as running to a cloud that follows them", () =>
    Effect.gen(function* () {
      const machine = yield* start([queued("d-1"), queued("d-2", "API")], {
        asked: { takesReports: true },
        active: [],
        ended: "d-1",
      });
      // The first was cancelled while it started, and the second is still taken.
      expect(yield* machine.report).toEqual(["d-1", { status: "running", threadId: "thread-7" }]);
      expect(yield* machine.report).toMatchObject(["d-2", { status: "failed" }]);
      expect(machine.launched[0]?.threadId).toBe("d-1");
      expect(machine.requests).not.toContainEqual(expect.stringContaining("/complete"));
    }),
  );
});

describe("the agents that work on them", () => {
  it.effect("are followed until they end, and only what lasts is told", () =>
    Effect.gen(function* () {
      const threads: Record<string, object> = {
        "thread-1": thread("interrupted"),
        "thread-2": thread("completed", {
          pullRequests: [
            { url: "https://git.test/web/pull/1", source: "agent" },
            { url: "https://git.test/web/pull/2", source: "stack-dismissed" },
          ],
        }),
      };
      const active = [
        { id: "d-1", status: "running", threadId: "thread-1" },
        { id: "d-2", status: "running", threadId: "thread-2" },
      ];
      const machine = yield* start([], { active, threads });
      yield* pass(15);
      // Only a new message that replaced the turn.
      threads["thread-1"] = thread("running");
      yield* pass(30);
      expect(yield* Queue.takeAll(machine.reports)).toEqual([
        [
          "d-2",
          {
            status: "finished",
            threadId: "thread-2",
            publishesActivity: false,
            pullRequestUrls: ["https://git.test/web/pull/1"],
            resultText: expect.stringMatching(/^Fixed in (?!.*(ana|abcdefgh))/u),
          },
        ],
      ]);
      active.pop();
      threads["thread-1"] = thread("running", { pendingRuntimeRequest: { kind: "user_input" } });
      yield* pass(60);
      threads["thread-1"] = thread("running");
      yield* pass(15);
      threads["thread-1"] = thread("failed", { lastError: "/home/ana/web: 401 sk-secret" });
      yield* pass(60);
      expect(yield* Queue.takeAll(machine.reports)).toMatchObject([
        ["d-1", { status: "waiting" }],
        ["d-1", { status: "running" }],
        ["d-1", { status: "failed", errorMessage: expect.not.stringContaining("ana") }],
      ]);
    }),
  );

  it.effect("show their pull requests as soon as there are any", () =>
    Effect.gen(function* () {
      const url = "https://git.test/web/pull/1";
      const threads: Record<string, object> = { "thread-1": thread("running") };
      const active = [{ id: "d-1", status: "running", threadId: "thread-1" }];
      const machine = yield* start([], { active, threads });
      yield* pass(30);
      threads["thread-1"] = thread("running", { pullRequests: [{ url, source: "agent" }] });
      yield* pass(60);
      expect(yield* Queue.takeAll(machine.reports)).toEqual([
        [
          "d-1",
          {
            status: "running",
            threadId: "thread-1",
            publishesActivity: false,
            pullRequestUrls: [url],
          },
        ],
      ]);
    }),
  );

  it.effect("are found again after a restart, or given up when they never began", () =>
    Effect.gen(function* () {
      const machine = yield* start([], {
        active: [
          { id: "d-1", status: "dispatched", threadId: null },
          { id: "d-2", status: "dispatched", threadId: null },
          { id: "d-3", status: "running", threadId: "deleted" },
        ],
        threads: { "d-1": thread("running") },
        ended: "d-3",
      });
      yield* pass(45);
      expect(yield* Queue.takeAll(machine.reports)).toMatchObject([
        ["d-1", { status: "running", threadId: "d-1" }],
        ["d-2", { status: "failed", errorMessage: expect.stringContaining("restarted") }],
        ["d-3", { status: "failed", errorMessage: "Someone deleted the thread." }],
      ]);
    }),
  );

  it.each([
    [thread("completed", { pendingBackgroundTasks: [{ kind: "subagent" }] }), "running"],
    [thread("completed", { pendingBackgroundTasks: [{ kind: "command" }] }), "finished"],
    [thread("completed", { hasActionableProposedPlan: true }), "waiting"],
    [thread("running", { pendingRuntimeRequest: { kind: "auth_refresh" } }), "running"],
    [thread("failed", { limitRecovery: { autoResume: true } }), "running"],
    [thread("failed", { lastErrorClass: "usage_limit" }), "failed"],
    [thread("cancelled"), "failed"],
    [null, "failed"],
  ])("read %j as %s", (shell, status) => {
    expect(progressOf(shell as never).status).toBe(status);
  });
});
