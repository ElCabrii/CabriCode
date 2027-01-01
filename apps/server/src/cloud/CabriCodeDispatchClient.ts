/**
 * Starts agents on the issues that the linked CabriCode cloud queued for this machine, and tells it
 * how each one goes. The machine asks; the cloud never runs anything here by itself. Off unless
 * whoever runs the server sets `CABRICODE_ACCEPT_ISSUE_DISPATCH=true`.
 *
 * @module cloud/CabriCodeDispatchClient
 */
import * as CabriCodeApi from "@cabricode/issue-tracker-cabricode/server/CabriCodeApi";
import { CABRICODE_HOST, CABRICODE_KIND } from "@cabricode/issue-tracker-cabricode/shared/issueUrl";
import { CommandId, type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CabriCodeActiveDispatch,
  CabriCodeClaimedDispatch,
  CabriCodeDispatchReportInput,
} from "@t3tools/contracts/cabricodeCloud";
import { DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as CabriCodeIssueSync from "../issue/CabriCodeIssueSync.ts";
import { readLinkedCloud } from "../issue/IssueTrackerHostLive.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { readDispatchProgress } from "./cabricodeDispatchProgress.ts";
import { readAgentActivityPublishingActive } from "./config.ts";

/** For a change the event stream missed. Otherwise work starts within a second or two. */
const POLL_INTERVAL_MS = 60_000;
/** While agents work here, so the cloud hears soon that one ended or waits for someone. */
const FOLLOW_INTERVAL = "15 seconds";
/**
 * A server restart, a message that replaces the running turn and an approval given at once all look
 * like an end or a wait for a moment, so the cloud only hears what holds for this long.
 */
const SETTLE_MS = 30_000;
const REQUEST_TIMEOUT = "30 seconds";
/** For about five minutes: the thread runs already, and the cloud has to hear of it. */
const REPORT_RETRIES = Schedule.exponential("1 second").pipe(Schedule.upTo({ times: 8 }));

/** The cloud shows `reason` to the org, so it never holds a path or another program's message. */
class DispatchStartError extends Schema.TaggedError<DispatchStartError>()("DispatchStartError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}

/** What a run turned into, and since when, until that has held long enough to say. */
type Unsettled = Map<string, { readonly state: string; readonly since: number }>;

/**
 * Tells the cloud what became of the runs it believes are under way here, and answers how many
 * there are. The cloud keeps that list, so nothing is lost when this server restarts.
 */
const followActive = Effect.fn("CabriCodeDispatchClient.followActive")(function* <E>(
  client: CabriCodeApi.CloudClient,
  environmentId: EnvironmentId,
  look: (dispatch: CabriCodeActiveDispatch) => Effect.Effect<CabriCodeDispatchReportInput, E>,
  unsettled: Unsettled,
) {
  const { dispatches } = yield* client.issueDispatchClient
    .listActive({ params: { environmentId } })
    .pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.catchIf(
        // A cloud from before this route.
        (error) => HttpClientError.isHttpClientError(error) && error.response?.status === 404,
        () => Effect.succeed({ dispatches: [] }),
      ),
    );
  for (const id of unsettled.keys()) {
    if (!dispatches.some((dispatch) => dispatch.id === id)) unsettled.delete(id);
  }
  yield* Effect.forEach(
    dispatches,
    Effect.fnUntraced(
      function* (dispatch) {
        const payload = yield* look(dispatch);
        const { pullRequestUrls = dispatch.pullRequestUrls } = payload;
        if (
          payload.status === dispatch.status &&
          dispatch.threadId !== null &&
          pullRequestUrls.join("\n") === dispatch.pullRequestUrls.join("\n")
        ) {
          unsettled.delete(dispatch.id);
          return;
        }
        if (payload.status !== "running") {
          const now = yield* Clock.currentTimeMillis;
          const state = `${payload.status}:${payload.errorMessage ?? ""}`;
          const seen = unsettled.get(dispatch.id);
          if (seen?.state !== state) unsettled.set(dispatch.id, { state, since: now });
          if (seen?.state !== state || now - seen.since < SETTLE_MS) return;
        }
        yield* client.issueDispatchClient
          .report({ params: { environmentId, dispatchId: dispatch.id }, payload })
          .pipe(
            Effect.timeout(REQUEST_TIMEOUT),
            // It ended since it was listed.
            Effect.catchTags({ CabriCodeConflictError: () => Effect.void }),
          );
        unsettled.delete(dispatch.id);
      },
      // The next look tries again, and the other runs are still told.
      (effect, { issueKey }) =>
        Effect.catch(effect, (cause) =>
          Effect.logWarning("Could not tell CabriCode Cloud how an agent is doing", {
            issue: issueKey,
            cause,
          }),
        ),
    ),
    { discard: true },
  );
  return dispatches.length;
});

/** Claims what is queued, one after the other, starts each, and tells the cloud how that went. */
const acceptQueued = Effect.fn("CabriCodeDispatchClient.acceptQueued")(function* (
  client: CabriCodeApi.CloudClient,
  environmentId: EnvironmentId,
  start: (dispatch: CabriCodeClaimedDispatch) => Effect.Effect<ThreadId, DispatchStartError>,
) {
  let started = 0;
  const { dispatches } = yield* client.issueDispatchClient
    .listQueued({ params: { environmentId } })
    .pipe(Effect.timeout(REQUEST_TIMEOUT));
  yield* Effect.forEach(
    dispatches,
    Effect.fnUntraced(function* ({ id: dispatchId }) {
      const params = { environmentId, dispatchId };
      const claimed = yield* client.issueDispatchClient.claim({ params }).pipe(
        Effect.timeout(REQUEST_TIMEOUT),
        // Cancelled since it was listed.
        Effect.catchTags({ CabriCodeConflictError: () => Effect.succeed(null) }),
      );
      if (claimed === null) return;
      const outcome = yield* start(claimed).pipe(
        Effect.map((threadId) => ({ status: "running", threadId }) as const),
        Effect.catch((error) =>
          Effect.logWarning("Could not start an agent on a dispatched issue", {
            issue: claimed.issueKey,
            cause: error,
          }).pipe(Effect.as({ status: "failed", errorMessage: error.reason } as const)),
        ),
      );
      if (outcome.status === "running") started += 1;
      yield* claimed.takesReports === true
        ? client.issueDispatchClient.report({ params, payload: outcome }).pipe(
            Effect.timeout(REQUEST_TIMEOUT),
            Effect.retry({
              schedule: REPORT_RETRIES,
              while: (error) => error._tag !== "CabriCodeConflictError",
            }),
            // Cancelled while it started. The thread stays, for whoever wants it.
            Effect.catchTags({ CabriCodeConflictError: () => Effect.void }),
          )
        : // An older cloud only asks whether the agent began.
          client.issueDispatchClient
            .complete({
              params,
              payload: outcome.status === "running" ? { ...outcome, status: "completed" } : outcome,
            })
            .pipe(Effect.timeout(REQUEST_TIMEOUT), Effect.retry(REPORT_RETRIES));
    }),
    { discard: true },
  );
  return started;
});

const makeStart = Effect.gen(function* () {
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;

  const failed = (reason: string) => (cause: unknown) => new DispatchStartError({ reason, cause });
  const unreadable = failed("The machine could not read its projects.");

  const pickModel = Effect.fnUntraced(function* (
    { defaultProvider, defaultModel }: CabriCodeClaimedDispatch,
    projectDefault: ReturnType<typeof resolveProjectSettings>["settings"]["defaultModelSelection"],
  ) {
    if (defaultProvider === null) {
      if (projectDefault === null) {
        return yield* new DispatchStartError({
          reason: "The project has no default model on this machine.",
        });
      }
      return defaultModel === null
        ? projectDefault
        : { instanceId: projectDefault.instanceId, model: defaultModel };
    }
    const provider = (yield* providers.getProviders).find(
      ({ instanceId, enabled }) => instanceId === defaultProvider && enabled,
    );
    const model = defaultModel ?? (provider && DEFAULT_MODEL_BY_PROVIDER[provider.driver]);
    if (provider === undefined || model === undefined) {
      return yield* new DispatchStartError({
        reason: `The machine cannot use the provider "${defaultProvider}".`,
      });
    }
    return { instanceId: provider.instanceId, model };
  });

  return Effect.fn("CabriCodeDispatchClient.start")(function* (dispatch: CabriCodeClaimedDispatch) {
    const { scopeKey, issueKey } = dispatch;
    const bound = yield* bindings.list().pipe(Effect.mapError(unreadable));
    // shortcut: the first of several projects bound to one scope; let a rule name the repository
    // if that turns out to matter.
    const project = (yield* projects.listShells().pipe(Effect.mapError(unreadable))).find(
      ({ id }) => {
        const binding = bound.get(id);
        return (
          binding?.tracker === CABRICODE_KIND &&
          binding.accountId === undefined &&
          binding.scope === scopeKey
        );
      },
    );
    if (project === undefined) {
      return yield* new DispatchStartError({
        reason: `No project on this machine uses the issues of ${scopeKey}.`,
      });
    }
    const current = yield* settings.getSettings.pipe(Effect.mapError(unreadable));
    const defaults = resolveProjectSettings(current, project.id, project).settings;
    const { threadId } = yield* launches
      .launch({
        commandId: CommandId.make(`cabricode-dispatch:${dispatch.id}`),
        // Known beforehand, so a server that restarts before it told the cloud finds it again.
        threadId: ThreadId.make(dispatch.id),
        projectId: project.id,
        title: `${issueKey}: ${dispatch.issueTitle}`.slice(0, 200).trim(),
        titleRenamed: true,
        modelSelection: yield* pickModel(dispatch, defaults.defaultModelSelection),
        runtimeMode: defaults.defaultRuntimeMode,
        interactionMode: "default",
        // Several can run at once, and none of them in the folder someone is working in.
        workspaceStrategy: (yield* launches.isNonGitProject(project.id))
          ? { type: "root" }
          : { type: "worktree", baseRef: "HEAD" },
        initialMessage: { text: dispatch.prompt, attachments: [] },
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(Effect.mapError(failed("The machine could not start a thread.")));
    // Before the cloud hears of the thread: it drops links this machine does not hold itself.
    yield* threadIssues
      .link({
        threadId,
        ref: {
          projectId: project.id,
          tracker: CABRICODE_KIND,
          host: CABRICODE_HOST,
          scope: scopeKey,
          key: issueKey,
        },
        url: dispatch.issueUrl,
        displayKey: issueKey,
        title: dispatch.issueTitle,
        source: "agent",
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not link a dispatched thread to its issue", { cause }),
        ),
      );
    return threadId;
  });
});

const run = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const httpClient = yield* HttpClient.HttpClient;
  const { refreshes } = yield* CabriCodeIssueSync.CabriCodeIssueSync;
  const start = yield* makeStart;
  const threads = yield* ThreadManagement.ThreadManagementService;

  const look = Effect.fn("CabriCodeDispatchClient.look")(function* (
    dispatch: CabriCodeActiveDispatch,
  ) {
    const threadId = dispatch.threadId ?? ThreadId.make(dispatch.id);
    // Starts and looks take turns, so a thread that is missing here is not about to appear.
    if (dispatch.threadId === null && (yield* threads.getThreadShell(threadId)) === null) {
      return {
        status: "failed",
        errorMessage: "The machine restarted before the agent began.",
      } as const;
    }
    return {
      ...(yield* readDispatchProgress(threads, threadId)),
      publishesActivity: yield* readAgentActivityPublishingActive(secrets),
    };
  });

  const unsettled: Unsettled = new Map();
  let active = 0;
  let due = true;
  let askedAt = 0;
  let failing = false;
  const accept = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (!due && active === 0 && now - askedAt < POLL_INTERVAL_MS) return;
    due = false;
    askedAt = now;
    // Read again each time: a relink replaces the credential.
    const cloud = yield* readLinkedCloud(secrets);
    if (cloud === null) return;
    const client = yield* CabriCodeApi.makeCloudClient(cloud).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    // First what ended: that makes room for what waits.
    active = yield* followActive(client, environmentId, look, unsettled);
    active += yield* acceptQueued(client, environmentId, start);
    failing = false;
  }).pipe(
    Effect.catch((cause) => {
      // An offline machine fails all day; only the first time is news.
      const log = failing ? Effect.logDebug : Effect.logWarning;
      failing = true;
      return log("Could not take dispatched issues from CabriCode Cloud", { cause });
    }),
  );
  const changes = refreshes.pipe(
    Stream.tap(() =>
      Effect.sync(() => {
        due = true;
      }),
    ),
  );
  yield* Stream.merge(changes, Stream.tick(FOLLOW_INTERVAL)).pipe(
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
    Stream.runForEach(() => accept),
    Effect.forkScoped,
  );
});

export const layer = Layer.unwrap(
  Effect.map(HostProcess.Environment, (env) =>
    env["CABRICODE_ACCEPT_ISSUE_DISPATCH"] === "true" ? Layer.effectDiscard(run) : Layer.empty,
  ),
);
